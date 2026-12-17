"""Translation-based registration and trajectory extraction for SAM manifests."""
import math
import statistics


def _point(value):
    if not isinstance(value, list) or len(value) != 2 or any(isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) for v in value):
        return None
    return tuple(value)


def prepare_tracking(manifest):
    if manifest.get('schema_version') != 2 or not isinstance(manifest.get('frames'), list):
        raise ValueError('This archive does not contain a compatible SAM manifest (version 2).')
    frames, objects = manifest['frames'], manifest.get('objects', [])
    count = manifest.get('frame_count')
    if not isinstance(count, int) or count <= 0 or len(frames) != count:
        raise ValueError('Manifest frame count is invalid.')
    if not isinstance(objects, list) or not objects:
        raise ValueError('Manifest contains no objects.')
    classes = {}
    for item in objects:
        ident, kind = item.get('id'), item.get('class')
        if not isinstance(ident, int) or ident <= 0 or ident in classes or kind not in ('pdms', 'zoospore'):
            raise ValueError('Manifest object IDs or classes are invalid.')
        classes[ident] = kind
    if 'pdms' not in classes.values():
        raise ValueError('Mark at least one PDMS object before processing.')
    indexed = []
    for i, frame in enumerate(frames):
        if not isinstance(frame, dict) or frame.get('frame_index') != i or not isinstance(frame.get('objects'), list):
            raise ValueError('Manifest frames are missing or out of order.')
        found = {}
        for obj in frame['objects']:
            ident = obj.get('id')
            if ident not in classes or ident in found or obj.get('class') != classes[ident]:
                raise ValueError('Manifest frame object IDs or classes are inconsistent.')
            found[ident] = _point(obj.get('centroid_xy')) if obj.get('present') is True else None
        if len(found) != len(classes): raise ValueError('Manifest frame is missing an object.')
        indexed.append(found)
    reference_index = manifest.get('prompt_frame_index')
    if not isinstance(reference_index, int) or not 0 <= reference_index < count:
        raise ValueError('Manifest reference frame is invalid.')
    reference = {ident: point for ident, point in indexed[reference_index].items() if classes[ident] == 'pdms' and point is not None}
    if not reference: raise ValueError('No PDMS mask is present on the reference frame.')
    results = []
    for frame, points in zip(frames, indexed):
        shifts = [(points[i][0]-p[0], points[i][1]-p[1]) for i, p in reference.items() if points[i] is not None]
        shift = (statistics.median(v[0] for v in shifts), statistics.median(v[1] for v in shifts)) if shifts else None
        rows = []
        for ident, kind in classes.items():
            point = points[ident]
            corrected = (point[0]-shift[0], point[1]-shift[1]) if point is not None and shift is not None else None
            rows.append({'id': ident, 'class': kind, 'original_xy': point, 'stabilized_xy': corrected})
        results.append({'frame_index': frame['frame_index'], 'timestamp_seconds': frame.get('timestamp_seconds'), 'anchor_count': len(shifts), 'shift_xy': shift, 'objects': rows})
    return results


def stabilized_canvas(records, width, height):
    """Return even canvas dimensions and the reference-origin offset."""
    translations = [(-r['shift_xy'][0], -r['shift_xy'][1]) if r['shift_xy'] is not None else (0, 0) for r in records]
    left = math.floor(min(0, *(x for x, _ in translations)))
    top = math.floor(min(0, *(y for _, y in translations)))
    right = math.ceil(max(width, *(width + x for x, _ in translations)))
    bottom = math.ceil(max(height, *(height + y for _, y in translations)))
    canvas_width, canvas_height = right - left, bottom - top
    return canvas_width + canvas_width % 2, canvas_height + canvas_height % 2, -left, -top
