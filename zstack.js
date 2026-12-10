let zstackListVersion = 0, zstackVersion = 0, zstackFolder = null, zstackFile = null, zstackStart = null, zstackEnd = null, zstackDragging = false, zstackBusy = false, zstackUrl = null, zstackDrag = null;
const zs = id => document.getElementById(id);
function zstackReset() {
  const preview=zs('zstackPreview'); preview.pause(); preview.removeAttribute('src'); preview.load(); if(zstackUrl) URL.revokeObjectURL(zstackUrl); zstackUrl=null;
  zstackVersion++; zstackFile = null; zstackFolder = null; zstackStart = zstackEnd = null;
  zs('zstackControls').hidden = true; zs('kymographResult').hidden = true;
  zs('generateKymograph').disabled = true; zs('downloadKymograph').disabled = true;
  zs('zstackStatus').textContent = 'Select a video to get started.';
}
async function refreshZstackFiles() {
  const version = ++zstackListVersion, folder = dir, select = zs('zstackFile'), previous = select.value;
  select.replaceChildren(new Option(folder ? 'Loading videos…' : 'Connect a folder to see videos', '')); select.disabled = true;
  if (zstackFolder && zstackFolder !== folder) zstackReset();
  if (!folder) { zstackReset(); return; }
  try {
    const entries = [];
    for await (const entry of folder.values()) if (entry.kind === 'file' && /\.(webm|mp4|mov|mkv|ogv)$/i.test(entry.name)) entries.push(entry);
    const videos = await Promise.all(entries.map(async entry => ({name:entry.name, modified:(await entry.getFile()).lastModified})));
    if (version !== zstackListVersion || folder !== dir) return;
    videos.sort((a,b) => b.modified-a.modified || a.name.localeCompare(b.name));
    select.replaceChildren(new Option(videos.length ? 'Select a video' : 'No videos in this folder', ''));
    for (const video of videos) select.add(new Option(video.name, video.name));
    if (videos.some(video => video.name === previous)) select.value = previous; else zstackReset();
    select.disabled = !videos.length;
  } catch (error) { if (version === zstackListVersion) { zstackReset(); select.replaceChildren(new Option('Could not read folder', '')); zs('zstackStatus').textContent = 'Could not read the folder: ' + error.message; } }
}
zs('refreshZstackFiles').onclick = refreshZstackFiles;
// Match Track video's sequential decoder probe and software fallback.
async function zstackProbeDecoder(track, m) {
  const originalConfig = track.getDecoderConfig.bind(track);
  async function probe() {
    const iterator = new m.CanvasSink(track, {poolSize:1}).canvases()[Symbol.asyncIterator]();
    try {
      const first = await iterator.next();
      if (first.done) throw new Error('The video contains no decodable frames.');
      const copy = document.createElement('canvas');
      copy.width = first.value.canvas.width; copy.height = first.value.canvas.height;
      copy.getContext('2d').drawImage(first.value.canvas, 0, 0);
      return copy;
    } finally { await iterator.return?.(); }
  }
  try { return await probe(); }
  catch (error) {
    if (error.name !== 'EncodingError' || typeof VideoDecoder === 'undefined') throw error;
    const config = {...await originalConfig(), hardwareAcceleration:'prefer-software'};
    if (!(await VideoDecoder.isConfigSupported(config)).supported) throw error;
    track.getDecoderConfig = async () => config;
    return await probe();
  }
}
zs('zstackFile').onchange = async () => {
  zstackReset(); const name = zs('zstackFile').value, folder = dir, version = zstackVersion;
  if (!name || !folder) return;
  zs('zstackStatus').textContent = 'Loading first frame…'; let input;
  try {
    const file = await (await folder.getFileHandle(name)).getFile(), m = await import('./mediabunny.mjs');
    input = new m.Input({formats:m.ALL_FORMATS, source:new m.BlobSource(file)});
    const track = await input.getPrimaryVideoTrack();
    if (!track || !await track.canDecode()) throw new Error('This browser cannot decode the video.');
    const frame = await zstackProbeDecoder(track, m);
    if (version !== zstackVersion || folder !== dir) return;
    const preview = zs('zstackPreview'), overlay = zs('zstackLine');
    overlay.width = frame.width; overlay.height = frame.height;
    zstackUrl = URL.createObjectURL(file); preview.src = zstackUrl;
    await new Promise((resolve, reject) => {
      preview.onloadedmetadata = () => resolve();
      preview.onerror = () => reject(new Error('The browser cannot play this video for preview.'));
      preview.load();
    });
    if (version !== zstackVersion || folder !== dir) return;
    if (preview.videoWidth !== frame.width || preview.videoHeight !== frame.height) throw new Error('Preview dimensions do not match decoded frames.');
    zstackFile = file; zstackFolder = folder; zs('zstackControls').hidden = false;
    zs('zstackSeek').max = Number.isFinite(preview.duration) ? preview.duration : 0; zs('zstackSeek').value=0; zstackUpdateTime();
    zs('zstackLineStatus').textContent = 'Draw a line to continue.'; zs('zstackStatus').textContent = 'Seek to a frame, then draw a line. The kymograph uses the entire video.';
  } catch (error) { if (version === zstackVersion) zs('zstackStatus').textContent = 'Could not load video: ' + error.message; }
  finally { input?.dispose(); }
};
function zstackPoint(event) {
  const canvas = zs('zstackLine'), rect = canvas.getBoundingClientRect();
  return {x:Math.max(0,Math.min(canvas.width-1,(event.clientX-rect.left)*canvas.width/rect.width)), y:Math.max(0,Math.min(canvas.height-1,(event.clientY-rect.top)*canvas.height/rect.height))};
}
function zstackDraw() {
  const canvas = zs('zstackLine'), ctx = canvas.getContext('2d'); ctx.clearRect(0,0,canvas.width,canvas.height);
  if (!zstackStart || !zstackEnd) return;
  const scale = Math.max(1, Math.max(canvas.width,canvas.height)/500);
  ctx.strokeStyle = '#102f3b'; ctx.lineWidth = 5*scale; ctx.beginPath(); ctx.moveTo(zstackStart.x,zstackStart.y); ctx.lineTo(zstackEnd.x,zstackEnd.y); ctx.stroke();
  ctx.strokeStyle = '#63fff0'; ctx.lineWidth = 2*scale; ctx.stroke();
  for (const p of [zstackStart,zstackEnd]) {ctx.fillStyle='#fff';ctx.beginPath();ctx.arc(p.x,p.y,4*scale,0,Math.PI*2);ctx.fill();}
  const length = Math.hypot(zstackEnd.x-zstackStart.x,zstackEnd.y-zstackStart.y);
  zs('zstackLineStatus').textContent = `Line length: ${length.toFixed(1)} pixels.`;
  zs('generateKymograph').disabled = length < 1 || zstackBusy;
}
function zstackUpdateTime() {
  const v=zs('zstackPreview'), format=t=>{t=Number.isFinite(t)?Math.floor(t):0;return Math.floor(t/60)+':'+String(t%60).padStart(2,'0')};
  zs('zstackSeek').value=v.currentTime||0; zs('zstackTime').textContent=format(v.currentTime)+' / '+format(v.duration);
}
zs('zstackPreview').ontimeupdate=zstackUpdateTime;
zs('zstackPreview').ondurationchange=()=>{const v=zs('zstackPreview');zs('zstackSeek').max=Number.isFinite(v.duration)?v.duration:0;zstackUpdateTime()};
zs('zstackPreview').onplay=()=>{zs('zstackPlay').textContent='Pause'};
zs('zstackPreview').onpause=()=>{zs('zstackPlay').textContent='Play'};
zs('zstackPlay').onclick=async()=>{const v=zs('zstackPreview');if(v.paused){try{await v.play()}catch(error){zs('zstackStatus').textContent='Could not play video: '+error.message}}else v.pause()};
zs('zstackSeek').oninput=()=>{zs('zstackPreview').currentTime=Number(zs('zstackSeek').value);zstackUpdateTime()};
const zstackOverlay = zs('zstackLine');
function zstackHit(point) {
  if (!zstackStart || !zstackEnd) return 'draw';
  const rect=zstackOverlay.getBoundingClientRect(), threshold=12*zstackOverlay.width/rect.width;
  if(Math.hypot(point.x-zstackStart.x,point.y-zstackStart.y)<=threshold)return 'start';
  if(Math.hypot(point.x-zstackEnd.x,point.y-zstackEnd.y)<=threshold)return 'end';
  const dx=zstackEnd.x-zstackStart.x,dy=zstackEnd.y-zstackStart.y, length=dx*dx+dy*dy;
  const t=length?Math.max(0,Math.min(1,((point.x-zstackStart.x)*dx+(point.y-zstackStart.y)*dy)/length)):0;
  return Math.hypot(point.x-(zstackStart.x+t*dx),point.y-(zstackStart.y+t*dy))<=threshold?'move':'draw';
}
zstackOverlay.onpointerdown = event => {
  if(zstackBusy)return; const point=zstackPoint(event), action=zstackHit(point);
  zstackDragging=true; zstackDrag={action,point,start:zstackStart&&{...zstackStart},end:zstackEnd&&{...zstackEnd}};
  if(action==='draw')zstackStart=zstackEnd={...point};
  zstackOverlay.setPointerCapture(event.pointerId);zs('kymographResult').hidden=true;zs('downloadKymograph').disabled=true;zstackDraw();
};
zstackOverlay.onpointermove = event => {
  const point=zstackPoint(event);
  if(!zstackDragging){zstackOverlay.style.cursor=zstackHit(point)==='move'?'move':zstackHit(point)==='draw'?'crosshair':'grab';return}
  const mode=zs('zstackOrientation').value, action=zstackDrag.action;
  if(action==='move'){
    const a=zstackDrag.start,b=zstackDrag.end,w=zstackOverlay.width-1,h=zstackOverlay.height-1;
    const dx=Math.max(-Math.min(a.x,b.x),Math.min(w-Math.max(a.x,b.x),point.x-zstackDrag.point.x));
    const dy=Math.max(-Math.min(a.y,b.y),Math.min(h-Math.max(a.y,b.y),point.y-zstackDrag.point.y));
    zstackStart={x:a.x+dx,y:a.y+dy};zstackEnd={x:b.x+dx,y:b.y+dy};
  }else{
    const movingStart=action==='start', fixed=movingStart?zstackEnd:zstackStart;
    if(mode==='horizontal')point.y=fixed.y;if(mode==='vertical')point.x=fixed.x;
    if(movingStart)zstackStart=point;else zstackEnd=point;
  }
  zstackDraw();
};
zstackOverlay.onpointerup = event => {if(!zstackDragging)return;zstackOverlay.onpointermove(event);zstackDragging=false;zstackDrag=null};
zstackOverlay.onpointercancel = () => {if(zstackDrag?.action==='draw'){zstackStart=zstackDrag.start;zstackEnd=zstackDrag.end}else if(zstackDrag){zstackStart=zstackDrag.start;zstackEnd=zstackDrag.end}zstackDragging=false;zstackDrag=null;zstackDraw();if(!zstackStart||!zstackEnd)zs('generateKymograph').disabled=true};
zs('zstackOrientation').onchange = () => {zstackStart=zstackEnd=null;zs('generateKymograph').disabled=true;zs('kymographResult').hidden=true;zs('downloadKymograph').disabled=true;zs('zstackLineStatus').textContent='Draw a line to continue.';zstackDraw()};
zs('cancelKymograph').onclick = () => { zstackVersion++; zs('zstackStatus').textContent='Cancelling…'; };
zs('generateKymograph').onclick = async () => {
  if (!zstackFile || !zstackStart || !zstackEnd || zstackBusy) return;
  const file=zstackFile, start={...zstackStart}, end={...zstackEnd}, version=++zstackVersion;
  const samples=Math.ceil(Math.hypot(end.x-start.x,end.y-start.y))+1, columns=[];
  zstackBusy=true; zs('generateKymograph').disabled=true; zs('cancelKymograph').hidden=false; zs('downloadKymograph').disabled=true; zs('kymographResult').hidden=true; zs('zstackStatus').textContent='Reading video frames…'; let input;
  try {
    const m=await import('./mediabunny.mjs'); input=new m.Input({formats:m.ALL_FORMATS,source:new m.BlobSource(file)});
    const track=await input.getPrimaryVideoTrack(); if (!track || !await track.canDecode()) throw new Error('This browser cannot decode the video.');
    await zstackProbeDecoder(track,m);
    if(version!==zstackVersion)return;
    const sink=new m.CanvasSink(track,{poolSize:1});
    const readCanvas=document.createElement('canvas');
    const readContext=readCanvas.getContext('2d',{willReadFrequently:true});
    for await (const frame of sink.canvases()) {
      if(version!==zstackVersion) return;
      if(columns.length>=16384 || samples>16384 || (columns.length+1)*samples>32000000) throw new Error('The kymograph is too large for this browser. Try a shorter video or a shorter line.');
      if(readCanvas.width!==frame.canvas.width || readCanvas.height!==frame.canvas.height){readCanvas.width=frame.canvas.width;readCanvas.height=frame.canvas.height;}
      readContext.drawImage(frame.canvas,0,0);
      const pixels=readContext.getImageData(0,0,readCanvas.width,readCanvas.height).data, column=new Uint8ClampedArray(samples*4);
      for(let i=0;i<samples;i++){const t=i/(samples-1),x=Math.round(start.x+(end.x-start.x)*t),y=Math.round(start.y+(end.y-start.y)*t),offset=(y*frame.canvas.width+x)*4;column.set(pixels.subarray(offset,offset+4),i*4);}
      columns.push(column);
      if(columns.length%20===0){zs('zstackStatus').textContent=`Processed ${columns.length} frames…`;await new Promise(resolve=>setTimeout(resolve,0));}
    }
    if(version!==zstackVersion)return; if(!columns.length)throw new Error('No video frames were found.');
    const canvas=zs('kymographCanvas');canvas.width=samples;canvas.height=columns.length;const ctx=canvas.getContext('2d'),image=ctx.createImageData(samples,columns.length);
    for(let frame=0;frame<columns.length;frame++)for(let position=0;position<samples;position++)image.data.set(columns[frame].subarray(position*4,position*4+4),(frame*samples+position)*4);
    ctx.putImageData(image,0,0);zs('kymographResult').hidden=false;zs('downloadKymograph').disabled=false;zs('zstackStatus').textContent=`Kymograph complete: ${columns.length} frames × ${samples} line samples.`;
  } catch(error) {if(version===zstackVersion)zs('zstackStatus').textContent='Could not generate kymograph: '+error.message;}
  finally {input?.dispose();zstackBusy=false;zs('cancelKymograph').hidden=true;if(version!==zstackVersion && zstackFile===file)zs('zstackStatus').textContent='Generation cancelled.';zs('generateKymograph').disabled=!zstackFile||!zstackStart||!zstackEnd||Math.hypot(zstackEnd.x-zstackStart.x,zstackEnd.y-zstackStart.y)<1;}
};
zs('downloadKymograph').onclick=()=>{zs('kymographCanvas').toBlob(blob=>{if(!blob)return;const url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=zstackFile.name.replace(/\.[^.]+$/,'')+'_kymograph.png';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);},'image/png');};
