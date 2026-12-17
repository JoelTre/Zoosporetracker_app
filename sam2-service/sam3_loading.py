"""Download SAM 3 weights with job-specific, measurable progress."""
from pathlib import Path


def download_sam3_checkpoint(job):
    from huggingface_hub import hf_hub_download, try_to_load_from_cache
    from huggingface_hub.utils import tqdm

    repo, filename = 'facebook/sam3', 'sam3.pt'
    job['message'] = 'Checking SAM 3 model download…'
    job['load_progress'] = {'stage':'checking'}
    cached = try_to_load_from_cache(repo, filename)
    if isinstance(cached, str) and Path(cached).is_file():
        return cached

    class DownloadProgress(tqdm):
        def __init__(self, *args, **kwargs):
            # A background web-server thread may not have a TTY.
            kwargs['disable'] = False
            super().__init__(*args, **kwargs)
            self.publish()
        def publish(self):
            if job.get('cancel'): raise InterruptedError()
            job['load_progress'] = {'stage':'download', 'bytes_downloaded':int(self.n), 'bytes_total':int(self.total) if self.total else None}
        def update(self, amount=1):
            result = super().update(amount)
            self.publish()
            return result

    job['message'] = 'Downloading SAM 3 model from Hugging Face…'
    job['load_progress'] = {'stage':'download', 'bytes_downloaded':0, 'bytes_total':None}
    return hf_hub_download(repo_id=repo, filename=filename, tqdm_class=DownloadProgress)
