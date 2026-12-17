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
from fractions import Fraction

import cv2
import numpy as np
import torch
from fastapi import FastAPI, File, Form, HTTPException, UploadFile, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response
from sam_tracking import prepare_tracking, stabilized_canvas
from sam3_adapter import iterate_sam3, iterate_sam3_similar
from sam3_loading import download_sam3_checkpoint

ROOT = Path(__file__).resolve().parent
CHECKPOINT = ROOT / 'sam2.1_hiera_tiny.pt'
app = FastAPI()
app.add_middleware(CORSMiddleware, allow_origins=['https://joeltre.github.io', 'http://localhost:8000', 'http://127.0.0.1:8000'], allow_methods=['GET', 'POST'], allow_headers=['*'], expose_headers=['X-Preview-Frame', 'X-Preview-Stage', 'X-Preview-Direction'])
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


def publish_preview(job, directory, frame_path, labels, marks, frame_index, stage, direction):
    """Queue a compact preview for every processed frame, in processing order."""
    image = cv2.imread(str(frame_path))
    if image is None or image.shape[:2] != labels.shape:
        raise RuntimeError(f'Could not create preview for frame {frame_index}.')
    color = image.copy()
    for obj_id, mark in enumerate(marks, 1):
        color[labels == obj_id] = (220, 220, 0) if mark['class'] == 'zoospore' else (30, 155, 255)
    image = cv2.addWeighted(image, 0.55, color, 0.45, 0)
    height, width = image.shape[:2]
    scale = min(1.0, 960 / max(width, height))
    if scale < 1:
        image = cv2.resize(image, (max(1, round(width * scale)), max(1, round(height * scale))), interpolation=cv2.INTER_AREA)
    ok, encoded = cv2.imencode('.jpg', image, [cv2.IMWRITE_JPEG_QUALITY, 75])
    if not ok: raise RuntimeError(f'Could not encode preview for frame {frame_index}.')
    preview_dir = directory / 'previews'
    preview_dir.mkdir(exist_ok=True)
    index = job.get('preview_count', 0)
    path = preview_dir / f'{index:09d}.jpg'
    path.write_bytes(encoded.tobytes())
    job.setdefault('preview_items', []).append({'frame': int(frame_index), 'stage': stage, 'direction': direction})
    job['preview_dir'] = str(preview_dir)
    job['preview_count'] = index + 1


def run(job_id, video, marks, directory, frame_index, create_overlay, resolution_percent, model_name, example_boxes):
    job = jobs[job_id]
    try:
        with lock:
            if job['cancel']: raise InterruptedError()
            if not torch.cuda.is_available(): raise RuntimeError('CUDA GPU is unavailable. Check the PyTorch installation and NVIDIA driver.')
            if model_name == 'sam2' and not CHECKPOINT.is_file(): raise RuntimeError('SAM 2 model checkpoint is missing. Run Setup SAM 2.bat.')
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
            if any(b['x'] + b['w'] > width or b['y'] + b['h'] > height for b in example_boxes): raise RuntimeError('A PDMS example box is outside the video frame.')
            job['message'] = f'Loading {model_name.upper()} model…'
            job['load_progress'] = {'stage':'initializing', 'model':model_name.upper()}
            output = directory / 'masks'; output.mkdir()
            with torch.inference_mode():
                similar_dir = None
                if model_name == 'sam2':
                    try:
                        from sam2.build_sam import build_sam2_video_predictor
                    except ImportError as error:
                        raise RuntimeError('SAM 2 is not installed in this service environment. Run Setup SAM 2.bat.') from error
                    predictor = build_sam2_video_predictor('configs/sam2.1/sam2.1_hiera_t.yaml', str(CHECKPOINT), device='cuda')
                    job.pop('load_progress', None)
                    job['message'] = 'Preparing video frames for SAM 2…'
                    state = predictor.init_state(video_path=str(frames), offload_video_to_cpu=True, offload_state_to_cpu=True)
                    for i, mark in enumerate(marks, 1):
                        if job['cancel']: raise InterruptedError()
                        predictor.add_new_points_or_box(inference_state=state, frame_idx=frame_index, obj_id=i, points=np.array([[mark['x'] * sam_width / width, mark['y'] * sam_height / height]], dtype=np.float32), labels=np.array([1], dtype=np.int32))
                    def results():
                        for reverse in (False, True):
                            for current, object_ids, logits in predictor.propagate_in_video(state, start_frame_idx=frame_index, reverse=reverse):
                                if reverse and current == frame_index: continue
                                yield current, object_ids, (logits[:, 0] > 0).cpu().numpy(), 'backward' if reverse else 'forward'
                    stream = results()
                else:
                    try:
                        from sam3.model.sam3_video_predictor import Sam3VideoPredictor
                    except ImportError as error:
                        raise RuntimeError('SAM 3 is not installed in this service environment. Run Setup SAM 3.bat and start Start SAM 3.bat.') from error
                    # The Windows PyTorch build may lack Flash Attention. SAM 3's
                    # decoder requests it exclusively; allow PyTorch's safe fallbacks.
                    if os.name == 'nt' and not torch.backends.cuda.is_flash_attention_available():
                        import sam3.model.decoder as sam3_decoder
                        from torch.nn.attention import sdpa_kernel, SDPBackend
                        sam3_decoder.sdpa_kernel = lambda _backend: sdpa_kernel([SDPBackend.FLASH_ATTENTION, SDPBackend.EFFICIENT_ATTENTION, SDPBackend.MATH])
                    checkpoint = download_sam3_checkpoint(job)
                    if job['cancel']: raise InterruptedError()
                    job['message'] = 'Initializing SAM 3 on the GPU…'
                    job['load_progress'] = {'stage':'initializing', 'model':'SAM 3'}
                    predictor = Sam3VideoPredictor(checkpoint_path=checkpoint)
                    if job['cancel']: raise InterruptedError()
                    job['message'] = 'Preparing SAM 3 video and prompts…'
                    job['load_progress'] = {'stage':'preparing'}
                    point_marks = list(marks)
                    if example_boxes:
                        similar_dir = directory / 'similar'; similar_dir.mkdir()
                        object_mapping = {}
                        concept_stream = iterate_sam3_similar(predictor, frames, example_boxes, frame_index, width, height)
                        concept_frames = set()
                        try:
                            for current, ids, binary_masks, direction in concept_stream:
                                if job['cancel']: raise InterruptedError()
                                if not 0 <= current < count or current in concept_frames: raise RuntimeError('SAM 3 returned an invalid or duplicate frame.')
                                concept_frames.add(current)
                                job.pop('load_progress', None)
                                binary_masks = np.asarray(binary_masks)
                                if binary_masks.shape != (len(ids), sam_height, sam_width): raise RuntimeError('SAM 3 returned masks with unexpected dimensions.')
                                labels = np.zeros((sam_height, sam_width), dtype=np.uint16)
                                for detected_id, binary_mask in zip(ids, binary_masks):
                                    detected_id = int(detected_id)
                                    if detected_id not in object_mapping:
                                        if len(marks) >= 255: raise RuntimeError('SAM 3 found more than 255 objects; use fewer examples or a shorter video.')
                                        marks.append({'class':'pdms', 'x':None, 'y':None, 'discovered_by':'sam3_visual_example', 'sam3_object_id':detected_id})
                                        object_mapping[detected_id] = len(marks)
                                    labels[binary_mask.astype(bool)] = object_mapping[detected_id]
                                if not cv2.imwrite(str(similar_dir / f'{current:06d}.png'), labels): raise RuntimeError('Could not write PDMS masks.')
                                publish_preview(job, directory, frames / f'{current:06d}.jpg', labels, marks, current, 'pdms', direction)
                                job['message'] = f'Finding similar PDMS: {len(concept_frames)} of {count} frames ({direction})…'
                        finally:
                            concept_stream.close()
                        if len(concept_frames) != count: raise RuntimeError('SAM 3 did not return all frames for similar PDMS detection.')
                        if not object_mapping: raise RuntimeError('SAM 3 did not find any PDMS objects. Try different examples.')
                    if point_marks:
                        job['message'] = 'Preparing SAM 3 point tracking…'
                        job['load_progress'] = {'stage':'preparing'}
                        stream = iterate_sam3(predictor, frames, point_marks, frame_index, width, height)
                    else:
                        def empty_results():
                            for current in range(count):
                                yield current, [], np.zeros((0, sam_height, sam_width), dtype=bool), 'forward'
                        stream = empty_results()
                processed = 0
                seen_frames = set()
                try:
                    for current, object_ids, masks, direction in stream:
                        if job['cancel']: raise InterruptedError()
                        if current in seen_frames or not 0 <= current < count: raise RuntimeError('SAM returned a duplicate or invalid frame number.')
                        seen_frames.add(current)
                        job.pop('load_progress', None)
                        masks = np.asarray(masks)
                        if masks.shape != (len(object_ids), sam_height, sam_width): raise RuntimeError(f'{model_name.upper()} returned masks with unexpected dimensions: {masks.shape}.')
                        labels = cv2.imread(str(similar_dir / f'{current:06d}.png'), cv2.IMREAD_UNCHANGED) if similar_dir else np.zeros((sam_height, sam_width), dtype=np.uint16)
                        if labels is None or labels.shape != (sam_height, sam_width): raise RuntimeError('Missing similar PDMS mask.')
                        for obj_id, mask in zip(object_ids, masks):
                            if not 1 <= int(obj_id) <= len(marks): raise RuntimeError('SAM returned an unexpected object ID.')
                            labels[mask.astype(bool)] = int(obj_id)
                        small_labels = labels
                        labels = cv2.resize(labels, (width, height), interpolation=cv2.INTER_NEAREST)
                        if not cv2.imwrite(str(output / f'{current:06d}.png'), labels): raise RuntimeError('Could not write a mask.')
                        processed += 1
                        publish_preview(job, directory, frames / f'{current:06d}.jpg', small_labels, marks, current, 'combined', direction)
                        job['message'] = f'Processed {processed} of {count} frames (current frame {current + 1}, {direction})…'

                finally:
                    stream.close()
                if len(seen_frames) != count: raise RuntimeError(f'{model_name.upper()} did not return every video frame.')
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
                'schema_version': 2, 'model': model_name.upper(), 'source_filename': job['name'], 'source_sha256': job['sha256'],
                'coordinate_system': 'Original decoded frame pixels: x increases right, y increases down; origin at upper left. Bounding boxes are [left, top, right, bottom] with right and bottom exclusive.',
                'mask_format': '16-bit PNG: pixel value is object ID; 0 is background. Per-frame PNGs contain exact raster mask coordinates.',
                'frame_size': {'width': width, 'height': height}, 'frame_count': count,
                'pdms_visual_examples_xywh': example_boxes,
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
                    # PyAV exposes presentation timestamps, unlike a constant-FPS VideoWriter.
                    try:
                        import av
                    except ImportError:
                        raise RuntimeError('Overlay timing requires PyAV. Run Setup SAM 2.bat again to install it.')
                    if width % 2 or height % 2: raise RuntimeError('The MP4 encoder requires even frame dimensions; original dimensions are odd.')
                    job['message'] = 'Creating overlay video…'
                    video_path = directory / 'sam2-overlay.mp4'
                    time_base = Fraction(1, 60000)
                    with av.open(str(video)) as source, av.open(str(video_path), 'w') as destination:
                        input_stream = source.streams.video[0]
                        stream = destination.add_stream('libx264', rate=30)
                        stream.width, stream.height = width, height
                        stream.pix_fmt = 'yuv420p'
                        stream.time_base = time_base
                        stream.codec_context.time_base = time_base
                        stream.codec_context.max_b_frames = 0
                        first_time = previous_pts = None
                        written = 0
                        for current, frame in enumerate(source.decode(input_stream)):
                            if job['cancel']: raise InterruptedError()
                            if current >= count: raise RuntimeError('Overlay decoder found more frames than the mask archive.')
                            if frame.pts is None or frame.time_base is None: raise RuntimeError('Source frame timestamps are unavailable; cannot preserve overlay timing.')
                            frame_time = frame.pts * frame.time_base
                            if first_time is None: first_time = frame_time
                            pts = round((frame_time - first_time) / time_base)
                            if previous_pts is not None and pts <= previous_pts: raise RuntimeError('Source frame timestamps are not strictly increasing; cannot preserve overlay timing.')
                            previous_pts = pts
                            image = frame.to_ndarray(format='bgr24')
                            labels = cv2.imread(str(output / f'{current:06d}.png'), cv2.IMREAD_UNCHANGED)
                            if image.shape[:2] != (height, width) or labels is None or labels.shape != (height, width): raise RuntimeError(f'Could not render frame {current}.')
                            color = image.copy()
                            for obj_id, mark in enumerate(marks, 1): color[labels == obj_id] = (220, 220, 0) if mark['class'] == 'zoospore' else (30, 155, 255)
                            rendered = av.VideoFrame.from_ndarray(cv2.addWeighted(image, 0.55, color, 0.45, 0), format='bgr24')
                            rendered.pts, rendered.time_base = pts, time_base
                            for packet in stream.encode(rendered): destination.mux(packet)
                            written += 1
                            if current % 30 == 0: job['message'] = f'Creating overlay video: {current + 1} of {count} frames…'
                        if written != count: raise RuntimeError(f'Overlay decoder found {written} frames but masks contain {count}.')
                        for packet in stream.encode(): destination.mux(packet)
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
    except torch.cuda.OutOfMemoryError:
        job.update(state='error', message='GPU memory was exhausted. Try a shorter video, fewer marked objects, or SAM 2.')
    except Exception as e:
        job.update(state='error', message='Processing failed: ' + str(e))
    finally:
        shutil.rmtree(directory / 'frames', ignore_errors=True)
        shutil.rmtree(directory / 'masks', ignore_errors=True)
        shutil.rmtree(directory / 'similar', ignore_errors=True)
        video.unlink(missing_ok=True)
        if torch.cuda.is_available(): torch.cuda.empty_cache()

@app.post('/jobs')
async def start(video: UploadFile = File(...), marks: str = Form(...), frame_index: int = Form(...), create_overlay: bool = Form(False), resolution_percent: float = Form(25), model_name: str = Form('sam2'), pdms_boxes: str = Form('[]')):
    try:
        if model_name not in ('sam2', 'sam3'): raise ValueError('Unsupported SAM model.')
        if frame_index < 0: raise ValueError('Invalid frame index.')
        if not math.isfinite(resolution_percent) or not 1 <= resolution_percent <= 100: raise ValueError('Resolution must be between 1 and 100 percent.')
        boxes = json.loads(pdms_boxes)
        if not isinstance(boxes, list) or len(boxes) > 20: raise ValueError('Provide at most 20 PDMS example boxes.')
        if boxes and model_name != 'sam3': raise ValueError('Similar PDMS detection requires SAM 3.')
        for box in boxes:
            if not isinstance(box, dict) or not all(isinstance(box.get(k), (int, float)) and math.isfinite(box[k]) and box[k] >= 0 for k in ('x','y','w','h')) or box['w'] < 1 or box['h'] < 1: raise ValueError('Invalid PDMS example box.')
        points = json.loads(marks)
        if not isinstance(points, list) or len(points) > 255 or not (points or boxes): raise ValueError('Mark objects or draw PDMS examples.')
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
    threading.Thread(target=run, args=(jid, path, points, directory, frame_index, create_overlay, resolution_percent, model_name, boxes), daemon=True).start()
    return {'id': jid}

def get_job(jid):
    if jid not in jobs: raise HTTPException(404, 'Job not found')
    return jobs[jid]

@app.get('/jobs/{jid}')
def status(jid: str):
    j = get_job(jid); return {'state': j['state'], 'message': j['message'], 'preview_version': j.get('preview_version', 0), 'preview_count': j.get('preview_count', 0), 'load_progress': j.get('load_progress') if j['state'] == 'running' else None, 'overlay_available': bool(j.get('overlay')), 'overlay_error': j.get('overlay_error')}

@app.get('/jobs/{jid}/preview')
def preview(jid: str):
    data = get_job(jid).get('preview')
    if data is None: raise HTTPException(404, 'Preview not ready')
    return Response(content=data, media_type='image/jpeg', headers={'Cache-Control': 'no-store'})

@app.get('/jobs/{jid}/preview-frames/{index}')
def preview_frame(jid: str, index: int):
    job = get_job(jid)
    items = job.get('preview_items', [])
    if index < 0 or index >= len(items): raise HTTPException(404, 'Preview frame not ready')
    path = Path(job['preview_dir']) / f'{index:09d}.jpg'
    if not path.is_file(): raise HTTPException(410, 'Preview frame already displayed')
    item = items[index]
    return FileResponse(path, media_type='image/jpeg', headers={'Cache-Control':'no-store', 'X-Preview-Frame':str(item['frame']), 'X-Preview-Stage':item['stage'], 'X-Preview-Direction':item['direction']})


@app.post('/jobs/{jid}/preview-frames/{index}/ack')
def acknowledge_preview(jid: str, index: int):
    job = get_job(jid)
    if index < 0 or index >= job.get('preview_count', 0): raise HTTPException(404, 'Preview frame not found')
    (Path(job['preview_dir']) / f'{index:09d}.jpg').unlink(missing_ok=True)
    return {'ok':True}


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
    return FileResponse(j['overlay'], media_type='video/mp4', filename='sam2-overlay.mp4', content_disposition_type='inline')


@app.get('/jobs/{jid}/tracking-measurements')
def tracking_measurements(jid: str):
    j = get_job(jid)
    if j['state'] != 'done' or 'measurements' not in j: raise HTTPException(404, 'Tracking measurements not available')
    return j['measurements']


@app.get('/jobs/{jid}/tracking-video')
def tracking_video(jid: str):
    j = get_job(jid)
    if j['state'] != 'done' or not j.get('tracking_video'): raise HTTPException(404, 'Tracking video not available')
    return FileResponse(j['tracking_video'], media_type='video/mp4', filename='stabilized.mp4', content_disposition_type='inline')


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
            try:
                import av
            except ImportError:
                raise RuntimeError('Video timing requires PyAV. Run Setup SAM 2.bat again to install it.')
            size = manifest.get('frame_size', {})
            width, height = size.get('width'), size.get('height')
            if not isinstance(width, int) or not isinstance(height, int) or width <= 0 or height <= 0:
                raise ValueError('Cannot create an MP4: frame dimensions must be positive.')
            canvas_width, canvas_height, offset_x, offset_y = stabilized_canvas(records, width, height)
            output = directory / 'stabilized.mp4'
            csv_path = directory / 'tracks.csv'
            uncertain = 0
            measurements = []
            try:
                with av.open(str(video)) as source, av.open(str(output), 'w') as destination, csv_path.open('w', newline='', encoding='utf-8') as csv_file:
                    stream = destination.add_stream('libx264', rate=30)
                    stream.width, stream.height = canvas_width, canvas_height
                    stream.pix_fmt = 'yuv420p'
                    time_base = Fraction(1, 60000)
                    stream.time_base = stream.codec_context.time_base = time_base
                    stream.codec_context.max_b_frames = 0
                    decoded = iter(source.decode(video=0))
                    first_time = previous_pts = None
                    fields = ['frame_index', 'timestamp_seconds', 'object_id', 'class', 'original_x', 'original_y', 'pdms_shift_x', 'pdms_shift_y', 'stabilized_x', 'stabilized_y', 'anchor_count', 'status']
                    out = csv.DictWriter(csv_file, fieldnames=fields); out.writeheader()
                    for record in records:
                        if job['cancel']: raise InterruptedError()
                        frame = next(decoded, None)
                        if frame is None: raise ValueError('Decoded video frames do not match the manifest.')
                        if frame.pts is None or frame.time_base is None: raise ValueError('Source frame timestamps are unavailable; cannot preserve video timing.')
                        frame_time = frame.pts * frame.time_base
                        if first_time is None: first_time = frame_time
                        pts = round((frame_time - first_time) / time_base)
                        if previous_pts is not None and pts <= previous_pts: raise ValueError('Source frame timestamps are not strictly increasing; cannot preserve video timing.')
                        previous_pts = pts
                        image = frame.to_ndarray(format='bgr24')
                        if image.shape[:2] != (height, width): raise ValueError('Decoded video frames do not match the manifest.')
                        shift = record['shift_xy']
                        measurements.append({'frame_index': record['frame_index'], 'time': float(frame_time - first_time), 'shift_xy': shift, 'objects': record['objects'], 'mask_objects': manifest['frames'][record['frame_index']]['objects']})
                        if shift is None:
                            uncertain += 1
                            cv2.putText(image, 'UNSTABILIZED: no PDMS anchor', (10, 30), cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 0, 255), 2)
                        dx, dy = (-shift[0], -shift[1]) if shift is not None else (0, 0)
                        matrix = np.array([[1, 0, offset_x + dx], [0, 1, offset_y + dy]], dtype=np.float32)
                        image = cv2.warpAffine(image, matrix, (canvas_width, canvas_height), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_CONSTANT)
                        for obj in record['objects']:
                            orig, point = obj['original_xy'], obj['stabilized_xy']
                            status = 'no_pdms_anchor' if shift is None else 'object_not_detected' if orig is None else 'ok'
                            out.writerow({'frame_index':record['frame_index'], 'timestamp_seconds':record['timestamp_seconds'], 'object_id':obj['id'], 'class':obj['class'], 'original_x':orig[0] if orig else '', 'original_y':orig[1] if orig else '', 'pdms_shift_x':shift[0] if shift else '', 'pdms_shift_y':shift[1] if shift else '', 'stabilized_x':point[0] if point else '', 'stabilized_y':point[1] if point else '', 'anchor_count':record['anchor_count'], 'status':status})
                            if point is not None and obj['class'] == 'zoospore':
                                cv2.circle(image, (round(point[0] + offset_x), round(point[1] + offset_y)), 4, (220, 220, 0), 1)
                        rendered = av.VideoFrame.from_ndarray(image, format='bgr24')
                        rendered.pts, rendered.time_base = pts, time_base
                        for packet in stream.encode(rendered): destination.mux(packet)
                        job['message'] = f'Tracked {record["frame_index"] + 1} of {len(records)} frames…'
                    if next(decoded, None) is not None: raise ValueError('The source video contains more frames than the manifest.')
                    for packet in stream.encode(): destination.mux(packet)
            finally:
                pass
            if not output.exists() or output.stat().st_size == 0: raise ValueError('The stabilized video was empty.')
            report = {'method':'Per-frame median translation of visible PDMS centroids relative to the selected prompt frame.', 'limitations':'Translation only; no rotation, scale, deformation, drift correction or mask quality validation. Frames without a PDMS anchor are not stabilized. Output MP4 preserves source frame timestamps and has no audio; final frame duration is determined by the encoder.', 'source_sha256':job['sha256'], 'reference_frame_index':manifest['prompt_frame_index'], 'frames_without_anchor':uncertain, 'frame_count':len(records), 'canvas_size': {'width': canvas_width, 'height': canvas_height}, 'reference_origin_on_canvas': [offset_x, offset_y], 'coordinate_note': 'CSV stabilized coordinates are relative to the original reference frame; add reference_origin_on_canvas to obtain video pixel coordinates.'}
            result = directory / 'sam-tracking.zip'
            job['message'] = 'Packaging tracking results…'
            with zipfile.ZipFile(result, 'w', zipfile.ZIP_DEFLATED) as package:
                package.write(csv_path, 'tracks.csv'); package.write(output, 'stabilized.mp4'); package.writestr('tracking-info.json', json.dumps(report, indent=2))
            job.update(state='done', result=str(result), tracking_video=str(output), measurements={'frames': measurements, 'canvas_offset': [offset_x, offset_y]}, message=f'Tracking complete. {uncertain} frames had no PDMS anchor.' if uncertain else 'Tracking complete.')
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
