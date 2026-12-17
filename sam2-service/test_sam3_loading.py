import sys
import types
import unittest
from unittest.mock import patch
from sam3_loading import download_sam3_checkpoint

class FakeProgress:
    def __init__(self, *args, **kwargs): self.n=kwargs.get('initial',0); self.total=kwargs.get('total')
    def update(self, amount=1): self.n+=amount; return True

class LoadingTests(unittest.TestCase):
    def test_download_reports_bytes_and_total(self):
        job={}
        def download(**kwargs):
            progress=kwargs['tqdm_class'](total=100, initial=20)
            self.assertEqual(job['load_progress']['bytes_downloaded'],20)
            progress.update(30)
            self.assertEqual(job['load_progress']['bytes_downloaded'],50)
            self.assertEqual(job['load_progress']['bytes_total'],100)
            return 'downloaded.pt'
        hub=types.ModuleType('huggingface_hub');hub.hf_hub_download=download;hub.try_to_load_from_cache=lambda *args:None
        utils=types.ModuleType('huggingface_hub.utils');utils.tqdm=FakeProgress
        with patch.dict(sys.modules,{'huggingface_hub':hub,'huggingface_hub.utils':utils}): self.assertEqual(download_sam3_checkpoint(job),'downloaded.pt')
    def test_cancellation_interrupts_download(self):
        job={'cancel':True}
        def download(**kwargs): return kwargs['tqdm_class'](total=100)
        hub=types.ModuleType('huggingface_hub');hub.hf_hub_download=download;hub.try_to_load_from_cache=lambda *args:None
        utils=types.ModuleType('huggingface_hub.utils');utils.tqdm=FakeProgress
        with patch.dict(sys.modules,{'huggingface_hub':hub,'huggingface_hub.utils':utils}):
            with self.assertRaises(InterruptedError): download_sam3_checkpoint(job)

if __name__=='__main__': unittest.main()
