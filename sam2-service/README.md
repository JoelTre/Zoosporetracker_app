# SAM 2 local service

This experimental first version follows objects you mark on a selected video frame. It does not discover all similar objects or detect new objects that enter later. SAM 2 masks can be wrong, particularly for small zoospores or overlapping PDMS. Inspect masks before analysis. A separate object ID and class are recorded for each click.

## One-time setup on Windows

1. Install Python 3.12 from https://www.python.org/downloads/ and select “Add Python to PATH”. The Python launcher must be available as `py -3.12`. Your existing Python installations can remain installed.
2. Install Git for Windows from https://git-scm.com/install/windows if it is not already installed.
3. Double-click `Setup SAM 2.bat` in this folder. It downloads PyTorch with NVIDIA CUDA support, Meta's SAM 2 code, dependencies, and the SAM 2.1 tiny checkpoint. The downloads are large and can take a while. If it fails, copy the error shown in the window.
4. Double-click `Start SAM 2.bat`. Leave that window open while processing. The service only listens on this computer.
5. Serve this app locally: open a second terminal in the app folder and run `py -3.12 -m http.server 8000`, then visit http://localhost:8000. Connect your video folder and open Segment anything. The existing published app will not contain local changes until it is updated separately.

Select a video, play or seek to a useful moment, and click Select current frame. Choose a class and click the centre of each object to follow. All objects in one run must be marked on the same frame. Click Process video. The preview updates periodically as SAM 2 propagates forward and backward; it does not show every frame. Download the ZIP when it finishes. Masks are numbered 16-bit PNG images; each pixel contains the object ID in `manifest.json` and zero means background. Frames are decoded with OpenCV and re-encoded to JPEG for SAM 2; frame timestamps are not preserved in the result. Overlapping object masks are resolved by object order.

The first run loads the model and can be slow. Frame extraction uses temporary disk space proportional to video length; long videos and many marked objects can exhaust GPU memory. Start with a short video. SAM 2's authors recommend WSL on Windows; this setup tries native Windows and may need adjustment on a particular computer. Closing the service stops processing. Temporary result ZIPs remain in the system temporary directory until manually removed.

## Outputs for tracking

Choose “Create a mask overlay video” before processing if you want a coloured MP4. After processing, download it or save it to the connected folder. It is an MPEG-4 Part 2, constant nominal frame rate preview with no audio; it does not preserve variable frame timing. An overlay encoding failure leaves the masks available.

The ZIP includes a version 2 manifest. Each frame has a zero-based index, an OpenCV-reported timestamp in seconds when valid, a PNG mask filename, and each marked object's ID, class, presence, pixel area, centroid and exclusive bounding box. The mask PNG is the exact list of object pixels: its 16-bit pixel value is the object ID. If masks overlap, later object IDs take precedence, and the measurements match the saved PNG. Pixel coordinates use the original decoded image, x right and y down. The source SHA-256 identifies the video. Timestamps are null if unavailable or non-monotonic; nominal FPS is not a substitute for real timestamps in variable-frame-rate video.

PDMS coordinates can serve as inputs for estimating frame-to-frame stabilization and zoospore coordinates can then be transformed using the same per-frame transform. This output does not itself compute stabilization or corrected tracks. Inspect masks and confirm frame and timing alignment before using data for measurements; SAM can lose or incorrectly segment marked objects.

## SAM input resolution and Track SAM

SAM input resolution defaults to 25% of both source width and height (one sixteenth of the pixel count). Source-frame click coordinates are mapped to the actual rounded SAM input dimensions; the labels are enlarged back to original dimensions with nearest-neighbour sampling. The manifest records the requested percentage, actual dimensions and x/y scales. Mask centroids and bounds are measured after upscaling and are in source-frame coordinates. Small zoospores may disappear at low resolution. SAM 2 also resizes input internally, so lowering this setting does not guarantee faster inference.

After marking at least one PDMS object and one zoospore, process the video and choose Save masks to folder. Track SAM lists compatible named archives beside their original video and checks the source SHA-256 before processing. It uses the per-axis median translation of visible PDMS centroids from the prompt frame, subtracts that shift from each zoospore centroid, and creates a stabilized MP4 and CSV inside a results ZIP. It does not estimate rotation or scale. If no anchor is present, the frame is explicitly flagged, shown unstabilized in the MP4, and has no corrected coordinates. A nonempty SAM mask is not evidence that the segmentation is accurate. Check masks, time alignment, and results before scientific interpretation. If available anchors change or masks shift in shape, centroid-based registration can jump.

To use an earlier downloaded SAM ZIP, put it next to the original video in the connected folder and name it exactly `<original video filename>.sam2.zip`; it must be a version 2 manifest with at least one marked PDMS and one marked zoospore. ZIP64 archives are not currently listed by the browser.
