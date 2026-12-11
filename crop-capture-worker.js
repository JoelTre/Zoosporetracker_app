// Crop capture frames off the page's animation loop so background tabs keep recording.
self.onmessage = async ({data}) => {
  const {readable, writable, crop} = data;
  try {
    const canvas = new OffscreenCanvas(crop.w, crop.h);
    const context = canvas.getContext('2d', {alpha: false});
    if (!context) throw new Error('Could not create a crop canvas.');
    const transform = new TransformStream({
      transform(frame, controller) {
        try {
          context.drawImage(frame, crop.x, crop.y, crop.w, crop.h, 0, 0, crop.w, crop.h);
          controller.enqueue(new VideoFrame(canvas, {timestamp: frame.timestamp, duration: frame.duration ?? undefined}));
        } finally { frame.close(); }
      }
    });
    self.postMessage({type: 'ready'});
    await readable.pipeThrough(transform).pipeTo(writable);
  } catch (error) {
    self.postMessage({type: 'error', message: error.message});
  }
};
