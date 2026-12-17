import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from sam_tracking import prepare_tracking

class TrackingTests(unittest.TestCase):
    def test_translation_and_missing_anchor(self):
        def entry(i, kind, point): return {'id': i, 'class': kind, 'present': point is not None, 'centroid_xy': point}
        objects=[{'id': 1, 'class':'pdms'}, {'id':2, 'class':'zoospore'}]
        frames=[{'frame_index':0,'objects':[entry(1,'pdms',[10,20]),entry(2,'zoospore',[30,40])]}, {'frame_index':1,'objects':[entry(1,'pdms',[13,18]),entry(2,'zoospore',[35,41])]}, {'frame_index':2,'objects':[entry(1,'pdms',None),entry(2,'zoospore',[36,42])]}]
        data=prepare_tracking({'schema_version':2,'frame_count':3,'prompt_frame_index':0,'objects':objects,'frames':frames})
        self.assertEqual(data[1]['shift_xy'], (3,-2))
        self.assertEqual(data[1]['objects'][1]['stabilized_xy'], (32,43))
        self.assertIsNone(data[2]['shift_xy'])
        self.assertIsNone(data[2]['objects'][1]['stabilized_xy'])
    def test_multiple_anchors_use_median_and_prompt_reference(self):
        objects=[{'id':i,'class':'pdms'} for i in (1,2,3)]+[{'id':4,'class':'zoospore'}]
        def make_frame(index, coords):
            return {'frame_index':index, 'objects':[{'id':o['id'], 'class':o['class'], 'present':True, 'centroid_xy':coords[o['id']]} for o in objects]}
        frames=[make_frame(0,{1:[11,19],2:[21,19],3:[100,100],4:[40,50]}),make_frame(1,{1:[10,20],2:[20,20],3:[30,20],4:[38,51]})]
        data=prepare_tracking({'schema_version':2,'frame_count':2,'prompt_frame_index':1,'objects':objects,'frames':frames})
        self.assertEqual(data[0]['shift_xy'], (1,-1))
        self.assertEqual(data[0]['objects'][3]['stabilized_xy'], (39,51))
        self.assertEqual(data[0]['anchor_count'], 3)
    def test_rejects_unordered_frames(self):
        objects=[{'id':1,'class':'pdms'}, {'id':2,'class':'zoospore'}]
        with self.assertRaises(ValueError): prepare_tracking({'schema_version':2,'frame_count':1,'prompt_frame_index':0,'objects':objects,'frames':[{'frame_index':1,'objects':[]}]})

    def test_pdms_only_stabilization(self):
        objects = [{'id': 1, 'class': 'pdms'}]
        frames = [{'frame_index': i, 'objects': [{'id': 1, 'class': 'pdms', 'present': True, 'centroid_xy': point}]} for i, point in enumerate(([10, 20], [14, 17]))]
        result = prepare_tracking({'schema_version': 2, 'frame_count': 2, 'prompt_frame_index': 0, 'objects': objects, 'frames': frames})
        self.assertEqual(result[1]['shift_xy'], (4, -3))
        self.assertEqual(result[1]['objects'][0]['stabilized_xy'], (10, 20))

    def test_rejects_missing_pdms(self):
        with self.assertRaises(ValueError): prepare_tracking({'schema_version':2,'frame_count':1,'frames':[{'frame_index':0,'objects':[]}], 'objects':[{'id':2,'class':'zoospore'}]})

if __name__=='__main__': unittest.main()
