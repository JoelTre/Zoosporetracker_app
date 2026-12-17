"""SAM 3 point-prompt video adapter, preserving user-assigned object IDs."""


def iterate_sam3(predictor, frames, marks, frame_index, width, height):
    session_id = predictor.handle_request({'type':'start_session', 'resource_path':str(frames), 'offload_video_to_cpu':True, 'offload_state_to_cpu':True})['session_id']
    try:
        for ident, mark in enumerate(marks, 1):
            predictor.handle_request({'type':'add_prompt', 'session_id':session_id, 'frame_index':frame_index,
                'points':[[mark['x']/width, mark['y']/height]], 'point_labels':[1], 'obj_id':ident, 'rel_coordinates':True})
        for direction in ('forward', 'backward'):
            request = {'type':'propagate_in_video', 'session_id':session_id, 'start_frame_index':frame_index,
                       'propagation_direction':direction, 'force_tracker_propagation':True}
            for item in predictor.handle_stream_request(request):
                current = item['frame_index']
                if direction == 'backward' and current == frame_index:
                    continue
                outputs = item['outputs']
                if outputs is None or 'out_obj_ids' not in outputs or 'out_binary_masks' not in outputs:
                    raise RuntimeError('SAM 3 returned an invalid frame output.')
                yield current, outputs['out_obj_ids'], outputs['out_binary_masks'], direction
    finally:
        predictor.handle_request({'type':'close_session', 'session_id':session_id})


def iterate_sam3_similar(predictor, frames, boxes, frame_index, width, height):
    session_id = predictor.handle_request({'type':'start_session', 'resource_path':str(frames), 'offload_video_to_cpu':True, 'offload_state_to_cpu':True})['session_id']
    try:
        normalized = [[b['x']/width, b['y']/height, b['w']/width, b['h']/height] for b in boxes]
        predictor.handle_request({'type':'add_prompt', 'session_id':session_id, 'frame_index':frame_index, 'bounding_boxes':normalized, 'bounding_box_labels':[1]*len(normalized)})
        request = {'type':'propagate_in_video', 'session_id':session_id, 'start_frame_index':frame_index, 'propagation_direction':'both'}
        seen = set()
        for item in predictor.handle_stream_request(request):
            current=item['frame_index']
            if current in seen:
                if current == frame_index: continue
                raise RuntimeError('SAM 3 returned a duplicate video frame.')
            seen.add(current)
            outputs=item['outputs']
            if outputs is None or 'out_obj_ids' not in outputs or 'out_binary_masks' not in outputs:
                raise RuntimeError('SAM 3 returned an invalid frame output.')
            yield current, outputs['out_obj_ids'], outputs['out_binary_masks'], 'backward' if current < frame_index else 'forward'
    finally:
        predictor.handle_request({'type':'close_session', 'session_id':session_id})
