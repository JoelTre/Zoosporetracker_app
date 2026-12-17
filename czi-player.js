// CZI playback for uncompressed, single-plane grayscale time series.
let cziState = null;
function setCziPlayIcon(playing) {
  const button = $('#cziPlay'), label = playing ? 'Pause' : 'Play';
  button.setAttribute('aria-label', label); button.title = label;
  button.querySelector('i').className = playing ? 'fa-solid fa-pause' : 'fa-solid fa-play';
}
let cziZoom = 1, cziPanX = 0, cziPanY = 0, cziDrag = null;
function updateCziZoom() {
  const viewport = $('#cziViewport');
  cziPanX = Math.min(0, Math.max(viewport.clientWidth * (1-cziZoom), cziPanX));
  cziPanY = Math.min(0, Math.max(viewport.clientHeight * (1-cziZoom), cziPanY));
  $('#cziCanvas').style.transform = `translate(${cziPanX}px, ${cziPanY}px) scale(${cziZoom})`;
  $('#cziZoomReset').hidden = cziZoom <= 1;
  $('#cziZoomStatus').textContent = `${Math.round(cziZoom*100)}% · Scroll to zoom, drag to move`;
}
function setCziZoom(zoom, x, y) {
  const viewport = $('#cziViewport'), next = Math.max(1, Math.min(8, zoom));
  x ??= viewport.clientWidth/2; y ??= viewport.clientHeight/2;
  const ratio = next/cziZoom;
  cziPanX = x-(x-cziPanX)*ratio; cziPanY = y-(y-cziPanY)*ratio;
  cziZoom = next; updateCziZoom();
}
function clearCziPlayer() {
  if (cziState) { cziState.stopped = true; clearTimeout(cziState.timer); }
  cziState = null;
  cziZoom = 1; cziPanX = cziPanY = 0; cziDrag = null;
  updateCziZoom();
  $('#cziPlayer').hidden = true;
  setCziPlayIcon(false);
  $('#cziStatus').textContent = '';
}
async function readCziFrames(file, current = () => true) {
  const read = async (offset, length) => new DataView(await file.slice(offset, offset + length).arrayBuffer());
  const str = (v, offset, length) => String.fromCharCode(...new Uint8Array(v.buffer, v.byteOffset + offset, length)).replace(/\0.*$/, '');
  const i64 = (v, offset) => { const n = Number(v.getBigInt64(offset, true)); if (!Number.isSafeInteger(n) || n < 0) throw Error('Invalid CZI segment size.'); return n; };
  let offset = 0, frames = [], signature = false;
  while (offset + 32 <= file.size) {
    const h = await read(offset, 32), id = str(h, 0, 16), size = i64(h, 16);
    if (offset === 0) signature = id === 'ZISRAWFILE';
    if (!signature || size === 0 || offset + 32 + size > file.size) throw Error('Invalid or incomplete CZI file.');
    if (id === 'ZISRAWSUBBLOCK') {
      const b = await read(offset + 32, Math.min(size, 512));
      if (b.byteLength < 48 || str(b, 16, 2) !== 'DV') throw Error('Unsupported CZI subblock.');
      const metadataSize = b.getInt32(0, true), dataSize = i64(b, 8), pixel = b.getInt32(18, true), compression = b.getInt32(34, true), count = b.getInt32(44, true);
      if (metadataSize < 0 || count < 2 || count > 20 || 48 + 20 * count > b.byteLength) throw Error('Invalid CZI dimensions.');
      const dims = {};
      for (let i = 0; i < count; i++) { const p = 48 + i * 20; dims[str(b,p,4)] = { start: b.getInt32(p+4,true), size: b.getInt32(p+8,true), stored: b.getInt32(p+16,true) }; }
      const w = dims.X?.stored, hgt = dims.Y?.stored;
      if (compression !== 0 || ![0,1].includes(pixel) || !w || !hgt || dims.X.size !== w || dims.Y.size !== hgt || dataSize !== w*hgt*(pixel === 1 ? 2 : 1) || 256 + metadataSize + dataSize > size) throw Error('This CZI layout or compression is not supported.');
      for (const [key, dim] of Object.entries(dims)) if (!['X','Y','T'].includes(key) && (dim.size !== 1 || dim.start !== 0)) throw Error('CZI files with multiple channels, Z planes, or scenes are not supported.');
      if (dims.T && dims.T.size !== 1) throw Error('This CZI time-series layout is not supported.');
      const metadata = new TextDecoder().decode((await read(offset + 32 + 256, metadataSize)).buffer);
      const timeText = metadata.match(/<AcquisitionTime>([^<]+)<\/AcquisitionTime>/)?.[1] || '';
      const parts = timeText.match(/^(.*?)(?:\.(\d+))?(Z|[+-]\d\d:\d\d)$/);
      const timestamp = parts ? Date.parse(parts[1]+parts[3]) + Number('0.'+(parts[2] || '0'))*1000 : Date.parse(timeText);
      frames.push({t:dims.T?.start ?? 0, w, h:hgt, pixel, timestamp, data:offset+32+256+metadataSize, size:dataSize});
    }
    offset += 32 + size;
    if (!current()) throw new DOMException('Cancelled','AbortError');
  }
  if (!frames.length) throw Error('No supported image frames were found.');
  frames.sort((a,b)=>a.t-b.t);
  if (frames.some((f,i)=>i && (f.t === frames[i-1].t || f.w !== frames[0].w || f.h !== frames[0].h))) throw Error('Tiled or mixed-size CZI frames are not supported.');
  return frames;
}
async function openCziPlayer(file, current) {
  const frames = await readCziFrames(file, current);
  if (!current()) return;
  const timeline = [0];
  for (let i=1; i<frames.length; i++) {
    const delta = frames[i].timestamp - frames[i-1].timestamp;
    timeline.push(timeline[i-1] + (Number.isFinite(delta) && delta > 0 ? delta : 100));
  }
  const state = cziState = {file, frames, timeline, index:0, playing:false, render:0, playback:0};
  $('#cziPlayer').hidden = false;
  $('#cziViewport').style.aspectRatio = `${frames[0].w} / ${frames[0].h}`;
  $('#cziViewport').style.width = `min(1088px, 100%, ${85*frames[0].w/frames[0].h}vh)`;
  updateCziZoom();
  $('#cziSeek').max = frames.length - 1;
  $('#cziSeek').value = 0;
  await drawCziFrame(state);
}
async function drawCziFrame(s) {
  const request = ++s.render, frame = s.frames[s.index], bytes = new Uint8Array(await s.file.slice(frame.data,frame.data+frame.size).arrayBuffer());
  if (s !== cziState || request !== s.render) return;
  const canvas = $('#cziCanvas'); canvas.width = frame.w; canvas.height = frame.h;
  const context = canvas.getContext('2d'), image = context.createImageData(frame.w,frame.h), raw = new DataView(bytes.buffer);
  // Use the frame's observed range for visibility; this affects preview only.
  let min = Infinity, max = -Infinity;
  for (let i=0; i<frame.w*frame.h; i++) { const v=frame.pixel===1?raw.getUint16(i*2,true):bytes[i]; if(v<min)min=v; if(v>max)max=v; }
  const scale = max>min ? 255/(max-min) : 0;
  for (let i=0; i<frame.w*frame.h; i++) { const v=frame.pixel===1?raw.getUint16(i*2,true):bytes[i], p=i*4, c=Math.round((v-min)*scale); image.data[p]=image.data[p+1]=image.data[p+2]=c; image.data[p+3]=255; }
  context.putImageData(image,0,0);
  $('#cziSeek').value=s.index;
  $('#cziStatus').textContent=`Frame ${s.index+1} of ${s.frames.length} · Preview contrast scaled to frame range`;
}
function stopCziPlayback(s) { s.playing=false; s.playback++; clearTimeout(s.timer); setCziPlayIcon(false); }
function cziPlaybackPosition(s) { return s.anchorPosition + (performance.now()-s.anchorClock)*s.speed; }
async function advanceCzi(s, run) {
  if (s!==cziState || !s.playing || run!==s.playback) return;
  const position=cziPlaybackPosition(s);
  let next=s.index;
  while (next+1<s.frames.length && s.timeline[next+1]<=position) next++;
  if (next>s.index) {
    s.index=next;
    try { await drawCziFrame(s); }
    catch(e) { if(s===cziState && run===s.playback){stopCziPlayback(s);$('#cziStatus').textContent='Could not read frame: '+e.message} return; }
    if (s!==cziState || !s.playing || run!==s.playback) return;
  }
  if (s.index>=s.frames.length-1) { stopCziPlayback(s); return; }
  const delay=Math.max(0,(s.timeline[s.index+1]-cziPlaybackPosition(s))/s.speed);
  s.timer=setTimeout(()=>advanceCzi(s,run),delay);
}
$('#cziPlay').onclick=async()=>{const s=cziState;if(!s)return;if(s.playing){stopCziPlayback(s);return}if(s.index===s.frames.length-1)s.index=0;s.playing=true;s.anchorClock=undefined;const run=++s.playback;setCziPlayIcon(true);try{await drawCziFrame(s);if(s!==cziState||!s.playing||run!==s.playback)return;s.speed=Number($('#cziSpeed').value);s.anchorPosition=s.timeline[s.index];s.anchorClock=performance.now();advanceCzi(s,run)}catch(e){if(s===cziState&&run===s.playback){stopCziPlayback(s);$('#cziStatus').textContent='Could not read frame: '+e.message}}};
$('#cziSpeed').onchange=()=>{const s=cziState;if(!s||!s.playing||s.anchorClock===undefined)return;s.anchorPosition=cziPlaybackPosition(s);s.anchorClock=performance.now();s.speed=Number($('#cziSpeed').value);clearTimeout(s.timer);const run=++s.playback;advanceCzi(s,run)};
async function seekCzi(index){const s=cziState;if(!s)return;stopCziPlayback(s);s.index=Math.max(0,Math.min(s.frames.length-1,index));try{await drawCziFrame(s)}catch(e){$('#cziStatus').textContent='Could not read frame: '+e.message}}
$('#cziPrev').onclick=()=>seekCzi(cziState.index-1);
$('#cziNext').onclick=()=>seekCzi(cziState.index+1);
$('#cziSeek').oninput=e=>seekCzi(Number(e.target.value));
$('#cziViewport').addEventListener('wheel', e=>{
  e.preventDefault();
  const rect=e.currentTarget.getBoundingClientRect();
  const delta=e.deltaMode===1?e.deltaY*16:e.deltaMode===2?e.deltaY*rect.height:e.deltaY;
  setCziZoom(cziZoom*Math.exp(-Math.max(-200,Math.min(200,delta))*0.002),e.clientX-rect.left,e.clientY-rect.top);
},{passive:false});
$('#cziViewport').addEventListener('pointerdown',e=>{
  if(e.button!==0 || e.target.closest('button'))return;
  cziDrag={id:e.pointerId,x:e.clientX,y:e.clientY,startX:e.clientX,startY:e.clientY,moved:false};
  e.currentTarget.setPointerCapture(e.pointerId);if(cziZoom>1)e.currentTarget.style.cursor='grabbing';
});
$('#cziViewport').addEventListener('pointermove',e=>{
  if(!cziDrag||e.pointerId!==cziDrag.id)return;
  if(Math.hypot(e.clientX-cziDrag.startX,e.clientY-cziDrag.startY)>4)cziDrag.moved=true;
  if(cziZoom>1){cziPanX+=e.clientX-cziDrag.x;cziPanY+=e.clientY-cziDrag.y;updateCziZoom()}
  cziDrag.x=e.clientX;cziDrag.y=e.clientY;
});
function endCziDrag(e){if(cziDrag&&e.pointerId===cziDrag.id){const click=e.type==='pointerup'&&!cziDrag.moved;cziDrag=null;e.currentTarget.style.cursor='grab';if(click&&cziState)$('#cziPlay').click()}}
$('#cziViewport').addEventListener('pointerup',endCziDrag);
$('#cziViewport').addEventListener('pointercancel',endCziDrag);
$('#cziViewport').addEventListener('lostpointercapture',endCziDrag);
$('#cziZoomReset').onclick=()=>setCziZoom(1);
window.addEventListener('resize',()=>{if(cziState)updateCziZoom()});
