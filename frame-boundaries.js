// Coordinates are in the tracked output canvas. Each block is the area drawn
// from the source frame; everything else is the synthesized background.
function frameBoundaryMask(metadata, time, width, height, step, frameIndex = null) {
  const frames = metadata.frames;
  let lo = 0, hi = frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (frames[mid].timestamp <= time + 0.00001) lo = mid + 1;
    else hi = mid;
  }
  let selected = Math.max(0, lo - 1);
  if (lo < frames.length && Math.abs(frames[lo].timestamp - time) < Math.abs(frames[selected].timestamp - time)) selected = lo;
  if (frameIndex !== null) {
    if (!frames[frameIndex]) throw new Error('Frame boundaries do not match the video frame count.');
    selected = frameIndex;
  }
  const frame = frames[selected], mask = new Uint8Array(width * height);
  for (const b of frame.blocks) {
    // Sampling uses the source pixel at the start of each step.
    const left = Math.max(0, Math.ceil(b.x / step));
    const top = Math.max(0, Math.ceil(b.y / step));
    const right = Math.min(width, Math.floor((b.x + b.width) / step));
    const bottom = Math.min(height, Math.floor((b.y + b.height) / step));
    for (let y = top; y < bottom; y++) mask.fill(1, y * width + left, y * width + Math.max(left, right));
  }
  return mask;
}

// The first and last source row blocks contain the four original frame corners.
function drawOriginalFrameCorners(ctx, blocks, width, height) {
  const first = blocks?.[0] || {x: 0, y: 0, width, height};
  const last = blocks?.[blocks.length - 1] || first;
  const length = Math.max(4, Math.min(30, width * 0.05, height * 0.05));
  ctx.save();
  ctx.strokeStyle = '#00ffff';
  ctx.lineWidth = Math.max(2, Math.min(width, height) / 500);
  ctx.lineCap = 'butt';
  ctx.beginPath();
  for (const [x, y, dx, dy] of [
    [first.x, first.y, 1, 1],
    [first.x + first.width, first.y, -1, 1],
    [last.x, last.y + last.height, 1, -1],
    [last.x + last.width, last.y + last.height, -1, -1]
  ]) {
    ctx.moveTo(x + dx * length, y);
    ctx.lineTo(x, y);
    ctx.lineTo(x, y + dy * length);
  }
  ctx.stroke();
  ctx.restore();
}
