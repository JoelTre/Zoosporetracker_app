import unittest
from sam3_adapter import iterate_sam3, iterate_sam3_similar

class FakePredictor:
    def __init__(self): self.requests=[]
    def handle_request(self, request):
        self.requests.append(request)
        return {'session_id':'abc'} if request['type']=='start_session' else {}
    def handle_stream_request(self, request):
        self.requests.append(request)
        if request['propagation_direction']=='both':
            sequence=[2,3,2,1,0]
        elif request['propagation_direction']=='forward': sequence=[2,3]
        else: sequence=[2,1,0]
        for frame in sequence: yield {'frame_index':frame, 'outputs':{'out_obj_ids':[1], 'out_binary_masks':['mask']}}

class AdapterTests(unittest.TestCase):
    def test_point_prompts_and_both_directions(self):
        predictor=FakePredictor()
        output=list(iterate_sam3(predictor,'frames',[{'x':50,'y':25}],2,100,100))
        self.assertEqual([x[0] for x in output],[2,3,1,0])
        prompt=next(r for r in predictor.requests if r['type']=='add_prompt')
        self.assertEqual(prompt['points'],[[0.5,0.25]])
        self.assertEqual(prompt['obj_id'],1)
        self.assertEqual(predictor.requests[-1]['type'],'close_session')
    def test_visual_boxes_are_normalized_and_seed_not_duplicated(self):
        predictor=FakePredictor()
        output=list(iterate_sam3_similar(predictor,'frames',[{'x':10,'y':20,'w':30,'h':40}],2,100,200))
        self.assertEqual([x[0] for x in output],[2,3,1,0])
        prompt=next(r for r in predictor.requests if r['type']=='add_prompt')
        self.assertEqual(prompt['bounding_boxes'],[[0.1,0.1,0.3,0.2]])
        self.assertEqual(prompt['bounding_box_labels'],[1])
        self.assertEqual(predictor.requests[-1]['type'],'close_session')
    def test_close_on_cancel(self):
        predictor=FakePredictor();stream=iterate_sam3(predictor,'frames',[{'x':1,'y':1}],2,100,100)
        next(stream);stream.close()
        self.assertEqual(predictor.requests[-1]['type'],'close_session')

if __name__=='__main__': unittest.main()
