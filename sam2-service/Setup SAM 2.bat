@echo off
cd /d "%~dp0"
if not exist .venv\Scripts\python.exe (
  echo Creating a Python environment with Python 3.12...
  py -3.12 -m venv .venv
  if errorlevel 1 goto fail
)
call .venv\Scripts\activate.bat
python -m pip install --upgrade pip
if errorlevel 1 goto fail
python -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cu128
if errorlevel 1 goto fail
set SAM2_BUILD_CUDA=0
python -m pip install "git+https://github.com/facebookresearch/sam2.git" fastapi uvicorn python-multipart opencv-python av
if errorlevel 1 goto fail
python -c "from urllib.request import urlretrieve; from pathlib import Path; p=Path('sam2.1_hiera_tiny.pt'); print('Downloading model...') if not p.exists() else print('Model already downloaded'); urlretrieve('https://dl.fbaipublicfiles.com/segment_anything_2/092824/sam2.1_hiera_tiny.pt', str(p)+'.part') if not p.exists() else None; Path(str(p)+'.part').replace(p) if not p.exists() else None"
if errorlevel 1 goto fail
echo Setup complete. Run Start SAM 2.bat next.
pause
exit /b 0
:fail
echo Setup failed. Please share the error shown above.
pause
exit /b 1
