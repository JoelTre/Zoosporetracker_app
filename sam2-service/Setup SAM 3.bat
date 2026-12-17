@echo off
cd /d "%~dp0"
if not exist .venv-sam3\Scripts\python.exe (
  py -3.12 -m venv .venv-sam3
  if errorlevel 1 goto fail
)
call .venv-sam3\Scripts\activate.bat
python -m pip install --upgrade pip "setuptools<81"
if errorlevel 1 goto fail
python -m pip install "torch==2.10.0" torchvision --index-url https://download.pytorch.org/whl/cu128
if errorlevel 1 goto fail
set SAM2_BUILD_CUDA=0
python -m pip install "numpy>=1.26,<2" "opencv-python<4.12" "triton-windows>=3.6,<3.7" "git+https://github.com/facebookresearch/sam2.git" "git+https://github.com/facebookresearch/sam3.git" fastapi uvicorn python-multipart av einops psutil pycocotools
if errorlevel 1 goto fail
python -c "import torch, cv2, sam2, sam3; from sam3.model.sam3_video_predictor import Sam3VideoPredictor; print('SAM packages imported. CUDA available:', torch.cuda.is_available())"
if errorlevel 1 goto fail
echo Setup complete. Authenticate with Hugging Face as described in the app.
pause
exit /b 0
:fail
echo Setup failed. Share the error above; your SAM 2 environment has not been changed.
pause
exit /b 1
