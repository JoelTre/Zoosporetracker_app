"""Local SAM 2 service. Run only on the same computer as the browser."""
import json
import csv
import hashlib
import math
import os
from pathlib import Path
import shutil
import tempfile
import threading
import uuid
import zipfile

import cv2
import numpy as np
import torch
from fastapi import FastAPI, File, Form, HTTPException, UploadFile, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from sam2.build_sam import build_sam2_video_predictor
from sam_tracking import prepare_tracking

ROOT = Path(__file__).resolve().parent
CHECKPOINT = ROOT / 'sam2.1_hiera_tiny.pt'
app = FastAPI()
app.add_middleware(CORSMiddleware, allow_origins=['https://joeltre.github.io', 'http://localhost:8000', 'http://127.0.0.1:8000'], allow_methods=['GET', 'POST'], allow_headers=['*'])
@app.middleware('http')
async def private_network_headers(request: Request, call_next):
    if request.method == 'POST' and request.headers.get('origin') not in {'https://joeltre.github.io', 'http://localhost:8000', 'http://127.0.0.1:8000'}:
        from fastapi.responses import JSONResponse
        return JSONResponse({'detail': 'Origin not allowed'}, status_code=403)
    response = await call_next(request)
    if request.headers.get('origin') in {'https://joeltre.github.io', 'http://localhost:8000', 'http://127.0.0.1:8000'} and request.headers.get('access-control-request-private-network') == 'true':
        response.headers['Access-Control-Allow-Private-Network'] = 'true'
    return response

jobs = {}
lock = threading.Lock()

def run(job_id, video, marks, directory, frame_index, create_overlay, resolution_percent):
    job = jobs[job_id]
    try:
        with lock:
            if job['cancel']: raise InterruptedError()
            if not torch.cuda.is_available(): raise RuntimeError('CUDA GPU is unavailable. Check the PyTorch installation and NVIDIA driver.')
            if not CHECKPOINT.is_file(): raise RuntimeError('SAM 2 model checkpoint is missing. Run setup again.')
            job['message'] = 'Extracting frames…'
            frames = directory / 'frames'; frames.mkdir()
            capture = cv2.VideoCapture(str(video))
            if not capture.isOpened(): raise RuntimeError('Could not open this video with OpenCV.')
            fps = capture.get(cv2.CAP_PROP_FPS)
            count = 0
            timestamps = []
            width = height = sam_width = sam_height = None
            while True:
                if job['cancel']: raise InterruptedError()
                ok, frame = capture.read()
                if not ok: break
                h, w = frame.shape[:2]
                if width is None:
                    width, height = w, h
                    sam_width = max(1, round(width * resolution_percent / 100))
                    sam_height = max(1, round(height * resolution_percent / 100))
                if (w, h) != (width, height): raise RuntimeError('Video frame dimensions changed.')
                timestamp = capture.get(cv2.CAP_PROP_POS_MSEC) / 1000.0
                timestamps.append(timestamp if math.isfinite(timestamp) and timestamp >= 0 else None)
                frame = cv2.resize(frame, (sam_width, sam_height), interpolation=cv2.INTER_AREA if resolution_percent < 100 else cv2.INTER_LINEAR)
                if not cv2.imwrite(str(frames / f'{count:06d}.jpg'), frame): raise RuntimeError('Could not write an extracted frame.')
                count += 1
                if count % 50 == 0: job['message'] = f'Extracted {count} frames…'
            capture.release()
            if not count: raise RuntimeError('No frames could be decoded.')
            if frame_index >= count: raise RuntimeError('The selected frame was not found in the decoded video. Try a different video.')
            job['message'] = 'Loading SAM 2 model…'
            predictor = build_sam2_video_predictor('configs/sam2.1/sam2.1_hiera_t.yaml', str(CHECKPOINT), device='cuda')
            output = directory / 'masks'; output.mkdir()
            with torch.inference_mode():
                state = predictor.init_state(video_path=str(frames), offload_video_to_cpu=True, offload_state_to_cpu=True)
                for i, mark in enumerate(marks, 1):
                    if job['cancel']: raise InterruptedError()
                    predictor.add_new_points_or_box(inference_state=state, frame_idx=frame_index, obj_id=i, points=np.array([[mark['x'] * sam_width / width, mark['y'] * sam_height / height]], dtype=np.float32), labels=np.array([1], dtype=np.int32))
                processed = 0
                for reverse in (False, True):
                    for current, object_ids, logits in predictor.propagate_in_video(state, start_frame_idx=frame_index, reverse=reverse):
                        if job['cancel']: raise InterruptedError()
                        if reverse and current == frame_index: continue
                        masks = (logits[:, 0] > 0).cpu().numpy()
                        labels = np.zeros(masks.shape[1:], dtype=np.uint16)
                        for obj_id, mask in zip(object_ids, masks): labels[mask] = int(obj_id)
                        small_labels = labels
                        labels = cv2.resize(labels, (width, height), interpolation=cv2.INTER_NEAREST)
                        if not cv2.imwrite(str(output / f'{current:06d}.png'), labels): raise RuntimeError('Could not write a mask.')
                        processed += 1
                        if processed == 1 or processed % 5 == 0 or processed == count:
                            image = cv2.imread(str(frames / f'{current:06d}.jpg'))
                            if image is not None:
                                overlay = image.copy()
                                for obj_id, mark in enumerate(marks, 1):
                                    overlay[small_labels == obj_id] = (220, 220, 0) if mark['class'] == 'zoospore' else (30, 155, 255)
                                image = cv2.addWeighted(image, 0.55, overlay, 0.45, 0)
                                ok, encoded = cv2.imencode('.jpg', image, [cv2.IMWRITE_JPEG_QUALITY, 80])
                                if ok:
                                    job['preview'] = encoded.tobytes()
                                    job['preview_version'] = processed
                        job['message'] = f'Processed {processed} of {count} frames (current frame {current + 1}, {"backward" if reverse else "forward"})…'
            # OpenCV timestamps are backend-dependent. Reject repeated or invalid values
            # rather than inventing timing from the nominal frame rate.
            timestamps_valid = all(t is not None for t in timestamps) and all(b > a for a, b in zip(timestamps, timestamps[1:]))
            if not timestamps_valid: timestamps = [None] * count
            job['message'] = 'Calculating mask coordinates…'
            frame_records = []
            for current in range(count):
                if job['cancel']: raise InterruptedError()
                mask_path = output / f'{current:06d}.png'
                labels = cv2.imread(str(mask_path), cv2.IMREAD_UNCHANGED)
                if labels is None or labels.shape != (height, width): raise RuntimeError(f'Missing or invalid mask for frame {current}.')
                instances = []
                for obj_id, mark in enumerate(marks, 1):
                    ys, xs = np.nonzero(labels == obj_id)
                    if len(xs):
                        instances.append({'id': obj_id, 'class': mark['class'], 'present': True, 'area_pixels': int(len(xs)), 'centroid_xy': [float(xs.mean()), float(ys.mean())], 'bbox_xyxy_exclusive': [int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1]})
                    else:
                        instances.append({'id': obj_id, 'class': mark['class'], 'present': False, 'area_pixels': 0, 'centroid_xy': None, 'bbox_xyxy_exclusive': None})
                frame_records.append({'frame_index': current, 'timestamp_seconds': timestamps[current], 'mask_file': f'masks/{current:06d}.png', 'objects': instances})
                if current % 50 == 0: job['message'] = f'Calculating mask coordinates: {current + 1} of {count} frames…'
            archive = directory / 'sam2-masks.zip'
            manifest = {
                'schema_version': 2, 'source_filename': job['name'], 'source_sha256': job['sha256'],
                'coordinate_system': 'Original decoded frame pixels: x increases right, y increases down; origin at upper left. Bounding boxes are [left, top, right, bottom] with right and bottom exclusive.',
                'mask_format': '16-bit PNG: pixel value is object ID; 0 is background. Per-frame PNGs contain exact raster mask coordinates.',
                'frame_size': {'width': width, 'height': height}, 'frame_count': count,
                'sam_input': {'requested_percent': resolution_percent, 'width': sam_width, 'height': sam_height, 'point_scale_x': sam_width / width, 'point_scale_y': sam_height / height, 'mask_resampling': 'nearest-neighbour to original frame size'},
                'frame_indexing': 'zero-based, decoded presentation order',
                'timestamp_source': 'OpenCV CAP_PROP_POS_MSEC' if timestamps_valid else 'unavailable or non-monotonic; timestamps set to null',
                'nominal_fps': fps if math.isfinite(fps) and fps > 0 else None,
                'prompt_frame_index': frame_index, 'objects': [{'id': i, **m} for i, m in enumerate(marks, 1)],
                'frames': frame_records,
                'note': 'Only marked objects are tracked. Overlapping masks are resolved in object order. Measurements describe the saved masks; no stabilization has been applied. Verify masks and timestamps before scientific analysis.'
            }
            job['message'] = 'Packaging masks…'
            with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED) as z:
                z.writestr('manifest.json', json.dumps(manifest, indent=2))
                for p in sorted(output.glob('*.png')): z.write(p, 'masks/' + p.name)
            overlay_error = None
            if create_overlay:
                try:
                    if not math.isfinite(fps) or fps <= 0: raise RuntimeError('The video has no usable nominal frame rate.')
                    if width % 2 or height % 2: raise RuntimeError('The MP4 encoder requires even frame dimensions; original dimensions are odd.')
                    job['message'] = 'Creating overlay video…'
                    video_path = directory / 'sam2-overlay.mp4'
                    source = cv2.VideoCapture(str(video))
                    writer = cv2.VideoWriter(str(video_path), cv2.VideoWriter_fourcc(*'mp4v'), fps, (width, height))
                    if not source.isOpened() or not writer.isOpened():
                        source.release(); writer.release()
                        raise RuntimeError('Could not open the MP4 video encoder.')
                    try:
                        for current in range(count):
                            if job['cancel']: raise InterruptedError()
                            ok, image = source.read()
                            labels = cv2.imread(str(output / f'{current:06d}.png'), cv2.IMREAD_UNCHANGED)
                            if not ok or image.shape[:2] != (height, width) or labels is None: raise RuntimeError(f'Could not render frame {current}.')
                            color = image.copy()
                            for obj_id, mark in enumerate(marks, 1): color[labels == obj_id] = (220, 220, 0) if mark['class'] == 'zoospore' else (30, 155, 255)
                            writer.write(cv2.addWeighted(image, 0.55, color, 0.45, 0))
                            if current % 30 == 0: job['message'] = f'Creating overlay video: {current + 1} of {count} frames…'
                    finally:
                        source.release(); writer.release()
                    if not video_path.exists() or video_path.stat().st_size == 0: raise RuntimeError('The overlay video was empty.')
                    job['overlay'] = str(video_path)
                except InterruptedError: raise
                except Exception as e:
                    overlay_error = str(e)
            message = f'Finished: {count} frames. Download the masks.'
            if overlay_error: message += ' Overlay video could not be created: ' + overlay_error
            job.update(state='done', message=message, result=str(archive), overlay_error=overlay_error)

    except InterruptedError:
        job.update(state='cancelled', message='Processing cancelled.')
    except Exception as e:
        job.update(state='error', message='Processing failed: ' + str(e))
    finally:
        shutil.rmtree(directory / 'frames', ignore_errors=True)
        shutil.rmtree(directory / 'masks', ignore_errors=True)
        video.unlink(missing_ok=True)
        if torch.cuda.is_available(): torch.cuda.empty_cache()

@app.post('/jobs')
async def start(video: UploadFile = File(...), marks: str = Form(...), frame_index: int = Form(...), create_overlay: bool = Form(False), resolution_percent: float = Form(25)):
    try:
        if frame_index < 0: raise ValueError('Invalid frame index.')
        if not math.isfinite(resolution_percent) or not 1 <= resolution_percent <= 100: raise ValueError('Resolution must be between 1 and 100 percent.')
        points = json.loads(marks)
        if not isinstance(points, list) or not 1 <= len(points) <= 255: raise ValueError('Mark between 1 and 255 objects.')
        for p in points:
            if p['class'] not in ('zoospore', 'pdms') or not all(isinstance(p[k], (int, float)) and 0 <= p[k] < 100000 for k in ('x', 'y')): raise ValueError('Invalid mark.')
    except (ValueError, KeyError, TypeError) as e: raise HTTPException(400, str(e))
    jid = uuid.uuid4().hex
    directory = Path(tempfile.mkdtemp(prefix='zoospore-sam2-'))
    path = directory / ('input' + Path(video.filename or '').suffix.lower())
    try:
        digest = hashlib.sha256()
        with path.open('wb') as f:
            while chunk := await video.read(1024 * 1024):
                digest.update(chunk); f.write(chunk)
    except Exception:
        shutil.rmtree(directory, ignore_errors=True); raise
    jobs[jid] = {'state': 'running', 'message': 'Waiting for the model…', 'cancel': False, 'name': Path(video.filename or 'video').name, 'sha256': digest.hexdigest()}
    threading.Thread(target=run, args=(jid, path, points, directory, frame_index, create_overlay, resolution_percent), daemon=True).start()
    return {'id': jid}

def get_job(jid):
    if jid not in jobs: raise HTTPException(404, 'Job not found')
    return jobs[jid]

@app.get('/jobs/{jid}')
def status(jid: str):
    j = get_job(jid); return {'state': j['state'], 'message': j['message'], 'preview_version': j.get('preview_version', 0), 'overlay_available': bool(j.get('overlay')), 'overlay_error': j.get('overlay_error')}

@app.get('/jobs/{jid}/preview')
def preview(jid: str):
    data = get_job(jid).get('preview')
    if data is None: raise HTTPException(404, 'Preview not ready')
    return Response(content=data, media_type='image/jpeg', headers={'Cache-Control': 'no-store'})

@app.post('/jobs/{jid}/cancel')
def cancel(jid: str):
    get_job(jid)['cancel'] = True; return {'ok': True}

@app.get('/jobs/{jid}/result')
def result(jid: str):
    j = get_job(jid)
    if j['state'] != 'done': raise HTTPException(409, 'Result not ready')
    return FileResponse(j['result'], filename='sam2-masks.zip')

@app.get('/jobs/{jid}/overlay')
def overlay(jid: str):
    j = get_job(jid)
    if j['state'] != 'done' or not j.get('overlay'): raise HTTPException(404, 'Overlay not available')
    return FileResponse(j['overlay'], media_type='video/mp4', filename='sam2-overlay.mp4')


def run_tracking(job_id, video, archive, directory):
    job = jobs[job_id]
    try:
        with lock:
            if job['cancel']: raise InterruptedError()
            job['message'] = 'Reading and checking SAM manifest…'
            with zipfile.ZipFile(archive) as package:
                info = package.getinfo('manifest.json')
                if info.file_size > 300 * 1024 * 1024: raise ValueError('Manifest is too large.')
                manifest = json.loads(package.read(info))
            if manifest.get('source_sha256') != job['sha256']:
                raise ValueError('This mask archive belongs to a different video (SHA-256 does not match).')
            records = prepare_tracking(manifest)
            capture = cv2.VideoCapture(str(video))
            if not capture.isOpened(): raise ValueError('Could not open the source video.')
            width, height = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH)), int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
            size = manifest.get('frame_size', {})
            if width != size.get('width') or height != size.get('height'):
                capture.release(); raise ValueError('The video dimensions do not match the manifest.')
            fps = capture.get(cv2.CAP_PROP_FPS)
            if not math.isfinite(fps) or fps <= 0 or width % 2 or height % 2:
                capture.release(); raise ValueError('Cannot create an MP4: frame rate must be available and both dimensions must be even.')
            output = directory / 'stabilized.mp4'
            writer = cv2.VideoWriter(str(output), cv2.VideoWriter_fourcc(*'mp4v'), fps, (width, height))
            if not writer.isOpened():
                capture.release(); raise ValueError('Could not open the MP4 encoder.')
            csv_path = directory / 'tracks.csv'
            uncertain = 0
            try:
                with csv_path.open('w', newline='', encoding='utf-8') as csv_file:
                    fields = ['frame_index', 'timestamp_seconds', 'object_id', 'class', 'original_x', 'original_y', 'pdms_shift_x', 'pdms_shift_y', 'stabilized_x', 'stabilized_y', 'anchor_count', 'status']
                    out = csv.DictWriter(csv_file, fieldnames=fields); out.writeheader()
                    for record in records:
                        if job['cancel']: raise InterruptedError()
                        ok, image = capture.read()
                        if not ok or image.shape[:2] != (height, width): raise ValueError('Decoded video frames do not match the manifest.')
                        shift = record['shift_xy']
                        if shift is None:
                            uncertain += 1
                            cv2.putText(image, 'UNSTABILIZED: no PDMS anchor', (10, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 0, 255), 2)
                        else:
                            matrix = np.array([[1, 0, -shift[0]], [0, 1, -shift[1]]], dtype=np.float32)
                            image = cv2.warpAffine(image, matrix, (width, height), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
                        for obj in record['objects']:
                            orig, point = obj['original_xy'], obj['stabilized_xy']
                            status = 'no_pdms_anchor' if shift is None else 'object_not_detected' if orig is None else 'ok'
                            out.writerow({'frame_index':record['frame_index'], 'timestamp_seconds':record['timestamp_seconds'], 'object_id':obj['id'], 'class':obj['class'], 'original_x':orig[0] if orig else '', 'original_y':orig[1] if orig else '', 'pdms_shift_x':shift[0] if shift else '', 'pdms_shift_y':shift[1] if shift else '', 'stabilized_x':point[0] if point else '', 'stabilized_y':point[1] if point else '', 'anchor_count':record['anchor_count'], 'status':status})
                            if point is not None and obj['class'] == 'zoospore':
                                cv2.circle(image, (round(point[0]), round(point[1])), 4, (220, 220, 0), 1)
                        writer.write(image)
                        job['message'] = f'Tracked {record["frame_index"] + 1} of {len(records)} frames…'
                extra, _ = capture.read()
                if extra: raise ValueError('The source video contains more frames than the manifest.')
            finally:
                capture.release(); writer.release()
            if not output.exists() or output.stat().st_size == 0: raise ValueError('The stabilized video was empty.')
            report = {'method':'Per-frame median translation of visible PDMS centroids relative to the selected prompt frame.', 'limitations':'Translation only; no rotation, scale, deformation, drift correction or mask quality validation. Frames without a PDMS anchor are not stabilized. Output MP4 is constant nominal frame rate without audio.', 'source_sha256':job['sha256'], 'reference_frame_index':manifest['prompt_frame_index'], 'frames_without_anchor':uncertain, 'frame_count':len(records)}
            result = directory / 'sam-tracking.zip'
            job['message'] = 'Packaging tracking results…'
            with zipfile.ZipFile(result, 'w', zipfile.ZIP_DEFLATED) as package:
                package.write(csv_path, 'tracks.csv'); package.write(output, 'stabilized.mp4'); package.writestr('tracking-info.json', json.dumps(report, indent=2))
            job.update(state='done', result=str(result), message=f'Tracking complete. {uncertain} frames had no PDMS anchor.')
    except InterruptedError:
        job.update(state='cancelled', message='Tracking cancelled.')
    except Exception as error:
        job.update(state='error', message='Tracking failed: ' + str(error))
    finally:
        video.unlink(missing_ok=True); archive.unlink(missing_ok=True)


@app.post('/tracking-jobs')
async def start_tracking(video: UploadFile = File(...), masks: UploadFile = File(...)):
    jid = uuid.uuid4().hex
    directory = Path(tempfile.mkdtemp(prefix='zoospore-sam-track-'))
    path = directory / ('input' + Path(video.filename or '').suffix.lower())
    archive = directory / 'masks.zip'
    digest = hashlib.sha256()
    try:
        with path.open('wb') as f:
            while chunk := await video.read(1024 * 1024): digest.update(chunk); f.write(chunk)
        with archive.open('wb') as f:
            while chunk := await masks.read(1024 * 1024): f.write(chunk)
    except Exception:
        shutil.rmtree(directory, ignore_errors=True); raise
    jobs[jid] = {'state':'running', 'message':'Waiting to track…', 'cancel':False, 'sha256':digest.hexdigest()}
    threading.Thread(target=run_tracking, args=(jid, path, archive, directory), daemon=True).start()
    return {'id':jid}
