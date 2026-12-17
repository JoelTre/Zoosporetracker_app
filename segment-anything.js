const segmentApi='http://127.0.0.1:8765';
let segmentMarks=[],segmentBoxes=[],segmentActions=[],segmentUrl=null,segmentResult=null,segmentVersion=0,segmentJob=null,segmentOverlayUrl=null,segmentFrameIndex=null,segmentFileObject=null,segmentBusy=false,segmentPreviewState=null;
async function refreshSegmentFiles(){
 const v=++segmentVersion,folder=dir,s=$('#segmentFile'),old=s.value;s.replaceChildren(new Option(folder?'Loading videos…':'Connect a folder to see videos',''));s.disabled=true;
 if(!folder)return;
 try{const files=[];for await(const e of folder.values())if(e.kind==='file'&&/\.(webm|mp4|mov|mkv|ogv)$/i.test(e.name))files.push(e.name);if(v!==segmentVersion||folder!==dir)return;files.sort((a,b)=>a.localeCompare(b));s.replaceChildren(new Option(files.length?'Select a video':'No videos in this folder',''));for(const n of files)s.add(new Option(n,n));if(files.includes(old))s.value=old;s.disabled=!files.length;if(!s.value)segmentClear();}catch(e){$('#segmentStatus').textContent='Could not read folder: '+e.message}
}
function segmentClearOverlayPreview(){const video=$('#segmentOverlayPreview');video.pause();video.removeAttribute('src');video.load();$('#segmentOverlayPreviewSection').hidden=true}
function segmentClear(){segmentStopPreview();segmentClearOverlayPreview();$('#segmentVideoDetails').open=true;segmentMarks=[];segmentBoxes=[];segmentActions=[];segmentFrameIndex=null;segmentFileObject=null;segmentResult=null;segmentOverlayUrl=null;$('#segmentDownload').disabled=true;$('#segmentSaveMasks').disabled=true;$('#segmentOverlayDownload').disabled=true;$('#segmentOverlaySave').disabled=true;$('#segmentRun').disabled=true;$('#segmentChooseFrame').disabled=true;$('#segmentLive').hidden=true;$('#segmentProgressSection').hidden=true;const c=$('#segmentCanvas');c.width=c.height=0;c._frame=null;const video=$('#segmentVideo');video.pause();video.removeAttribute('src');video.load();if(segmentUrl)URL.revokeObjectURL(segmentUrl);segmentUrl=null}
$('#segmentRefresh').onclick=refreshSegmentFiles;
$('#segmentFile').onchange=async()=>{segmentClear();if(!$('#segmentFile').value)return;try{const file=await(await dir.getFileHandle($('#segmentFile').value)).getFile();segmentFileObject=file;segmentUrl=URL.createObjectURL(file);const video=$('#segmentVideo');video.src=segmentUrl;video.load();await new Promise((resolve,reject)=>{video.onloadeddata=resolve;video.onerror=()=>reject(Error('The browser could not decode the video.'))});$('#segmentChooseFrame').disabled=false;$('#segmentStatus').textContent='Play or seek the video, then select a frame.'}catch(e){$('#segmentStatus').textContent=e.message}};
// Decode in presentation order so the frame number matches the Python service.
async function segmentDecodeFrame(file, target, preferSoftware = false) {
  const m = await import('./mediabunny.mjs');
  const input = new m.Input({formats:m.ALL_FORMATS, source:new m.BlobSource(file)});
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw Error('No video track was found.');
    if (preferSoftware) {
      const config = {...await track.getDecoderConfig(), hardwareAcceleration:'prefer-software'};
      if (typeof VideoDecoder === 'undefined' || !(await VideoDecoder.isConfigSupported(config)).supported)
        throw Error('Software decoding is not available for this video.');
      track.getDecoderConfig = async () => config;
    } else if (!await track.canDecode()) throw Error('This browser cannot decode this video.');
    const sink = new m.CanvasSink(track, {poolSize:2});
    let index = 0, chosen = null;
    const canvas = document.createElement('canvas');
    for await (const frame of sink.canvases()) {
      // Copy before advancing: the sink reuses canvases from its pool.
      if (canvas.width !== frame.canvas.width) canvas.width = frame.canvas.width;
      if (canvas.height !== frame.canvas.height) canvas.height = frame.canvas.height;
      canvas.getContext('2d').drawImage(frame.canvas, 0, 0);
      chosen = {canvas, index};
      if (frame.timestamp + frame.duration > target + 1e-7) break;
      index++;
    }
    if (!chosen) throw Error('No video frame was found.');
    return chosen;
  } finally { input.dispose(); }
}
$('#segmentChooseFrame').onclick = async () => {
  const video = $('#segmentVideo'), button = $('#segmentChooseFrame');
  if (!segmentFileObject) return;
  video.pause(); button.disabled = true; $('#segmentFile').disabled = true; $('#segmentRun').disabled = true;
  $('#segmentStatus').textContent = 'Finding the selected video frame…';
  try {
    let selected;
    try { selected = await segmentDecodeFrame(segmentFileObject, video.currentTime); }
    catch (error) {
      if (error.name !== 'EncodingError' && !/decod/i.test(error.message)) throw error;
      $('#segmentStatus').textContent = 'Retrying with software video decoding…';
      try { selected = await segmentDecodeFrame(segmentFileObject, video.currentTime, true); }
      catch (retryError) { throw Error('Video decoding failed with both hardware and software: ' + retryError.message); }
    }
    const c = $('#segmentCanvas'); c.width = selected.canvas.width; c.height = selected.canvas.height;
    const ctx = c.getContext('2d'); ctx.drawImage(selected.canvas, 0, 0);
    c._frame = ctx.getImageData(0, 0, c.width, c.height);
    segmentFrameIndex = selected.index; segmentMarks = []; segmentBoxes = []; segmentActions = []; segmentResult = null; segmentOverlayUrl = null; segmentClearOverlayPreview();
    segmentStopPreview();
    $('#segmentOverlayDownload').disabled = true; $('#segmentOverlaySave').disabled = true;
    $('#segmentDownload').disabled = true; $('#segmentSaveMasks').disabled=true; $('#segmentLive').hidden = true;
    $('#segmentVideoDetails').open = false;
    $('#segmentStatus').textContent = `Frame ${segmentFrameIndex + 1} selected. Click the objects to follow.`;
  } catch (e) {
    segmentFrameIndex = null;
    $('#segmentStatus').textContent = 'Could not select frame: ' + e.message;
  } finally { button.disabled = false; $('#segmentFile').disabled = false; }
};
function segmentDraw(){
  const c=$('#segmentCanvas'),ctx=c.getContext('2d');if(!c._frame)return;
  ctx.putImageData(c._frame,0,0);
  for(const [i,p] of segmentMarks.entries()){
    ctx.fillStyle=p.class==='zoospore'?'#00e1e1':'#ff9b36';ctx.beginPath();ctx.arc(p.x,p.y,Math.max(3,c.width/250),0,Math.PI*2);ctx.fill();ctx.font=`bold ${Math.max(12,c.width/70)}px sans-serif`;ctx.fillText(String(i+1),p.x+5,p.y-5);
  }
  ctx.strokeStyle='#ff9b36';ctx.lineWidth=Math.max(2,c.width/500);
  for(const box of segmentBoxes)ctx.strokeRect(box.x,box.y,box.w,box.h);
  if(segmentDragPreview){ctx.save();ctx.setLineDash([Math.max(4,c.width/200),Math.max(3,c.width/300)]);ctx.fillStyle='rgba(255,155,54,0.15)';ctx.fillRect(segmentDragPreview.x,segmentDragPreview.y,segmentDragPreview.w,segmentDragPreview.h);ctx.strokeRect(segmentDragPreview.x,segmentDragPreview.y,segmentDragPreview.w,segmentDragPreview.h);ctx.restore()}
  $('#segmentRun').disabled=!(segmentMarks.length||segmentBoxes.length);
}
$('#segmentModel').onchange=()=>{
  $('#segmentSam3Options').hidden=$('#segmentModel').value!=='sam3';
  if($('#segmentModel').value!=='sam3'){segmentBoxes=[];segmentActions=segmentActions.filter(action=>action!=='box');}
  segmentDraw();
};
function segmentCanvasPoint(event){const c=$('#segmentCanvas'),r=c.getBoundingClientRect();return {x:Math.max(0,Math.min(c.width,(event.clientX-r.left)*c.width/r.width)),y:Math.max(0,Math.min(c.height,(event.clientY-r.top)*c.height/r.height))}}
let segmentDragStart=null,segmentDragPreview=null;
$('#segmentCanvas').onpointerdown=e=>{
  if(!e.currentTarget.width||segmentFrameIndex===null||segmentBusy)return;
  segmentDragStart=segmentCanvasPoint(e);e.currentTarget.setPointerCapture(e.pointerId);
};
$('#segmentCanvas').onpointermove=e=>{
  if(!segmentDragStart||segmentBusy||$('#segmentModel').value!=='sam3'||!$('#segmentSimilarPdms').checked||$('#segmentClass').value!=='pdms')return;
  const end=segmentCanvasPoint(e),start=segmentDragStart;
  segmentDragPreview={x:Math.min(start.x,end.x),y:Math.min(start.y,end.y),w:Math.abs(end.x-start.x),h:Math.abs(end.y-start.y)};
  segmentDraw();
};
$('#segmentCanvas').onpointerup=e=>{
  if(!segmentDragStart||segmentBusy)return;
  const end=segmentCanvasPoint(e),start=segmentDragStart;segmentDragStart=null;segmentDragPreview=null;
  if($('#segmentModel').value==='sam3'&&$('#segmentSimilarPdms').checked&&$('#segmentClass').value==='pdms'){
    const box={x:Math.min(start.x,end.x),y:Math.min(start.y,end.y),w:Math.abs(end.x-start.x),h:Math.abs(end.y-start.y)};
    if(box.w<3||box.h<3){segmentDraw();$('#segmentStatus').textContent='Drag a box around a PDMS example.';return}
    if(segmentBoxes.length>=20){segmentDraw();$('#segmentStatus').textContent='Use at most 20 PDMS example boxes.';return}
    segmentBoxes.push(box);segmentActions.push('box');
    $('#segmentStatus').textContent=`${segmentBoxes.length} PDMS example box(es). Mark zoospores individually, then process.`;
  }else{segmentMarks.push({...end,class:$('#segmentClass').value});segmentActions.push('point')}
  segmentDraw();
};
function segmentCancelDrag(){segmentDragStart=null;segmentDragPreview=null;segmentDraw()}
$('#segmentCanvas').onpointercancel=segmentCancelDrag;
$('#segmentCanvas').onlostpointercapture=()=>{if(segmentDragStart)segmentCancelDrag()};
$('#segmentUndo').onclick=()=>{if(segmentBusy)return;const action=segmentActions.pop();if(action==='box')segmentBoxes.pop();if(action==='point')segmentMarks.pop();segmentDraw()};
$('#segmentCancel').onclick=async()=>{if(segmentJob)try{await fetch(segmentApi+'/jobs/'+segmentJob+'/cancel',{method:'POST'})}catch{}$('#segmentStatus').textContent='Cancellation requested…'};
function segmentStopPreview(){
  if(!segmentPreviewState)return;
  segmentPreviewState.stopped=true;
  if(segmentPreviewState.url)URL.revokeObjectURL(segmentPreviewState.url);
  segmentPreviewState=null;
}
function segmentQueuePreview(state,count){
  if(!state||state.stopped)return;
  state.available=Math.max(state.available,count||0);
  if(!state.playing&&state.next<state.available){state.playing=true;segmentPlayPreviews(state)}
}
async function segmentPlayPreviews(state){
  try{
    while(!state.stopped&&state.next<state.available){
      const index=state.next,response=await fetch(`${segmentApi}/jobs/${state.job}/preview-frames/${index}`);
      if(!response.ok)throw Error(`Could not load preview ${index+1} (HTTP ${response.status}).`);
      const frame=response.headers.get('X-Preview-Frame'),stage=response.headers.get('X-Preview-Stage'),direction=response.headers.get('X-Preview-Direction');
      const blob=await response.blob(),url=URL.createObjectURL(blob),decoded=new Image();decoded.src=url;
      try{await decoded.decode()}catch(error){URL.revokeObjectURL(url);throw error}
      if(state.stopped){URL.revokeObjectURL(url);break}
      const old=state.url;state.url=url;
      $('#segmentLiveImage').src=url;$('#segmentLive').hidden=false;
      $('#segmentLiveStatus').textContent=`${stage==='pdms'?'PDMS detection':'Mask result'} · frame ${Number(frame)+1} (${direction}) · preview ${index+1} of ${state.available}`;
      // Wait for a paint before displaying the next frame; hidden tabs catch up later.
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      if(old)URL.revokeObjectURL(old);
      if(state.stopped)break;
      const ack=await fetch(`${segmentApi}/jobs/${state.job}/preview-frames/${index}/ack`,{method:'POST'});
      if(!ack.ok)throw Error(`Could not release preview ${index+1} (HTTP ${ack.status}).`);
      state.next++;
    }
    if(!state.stopped&&state.finished&&state.next>=state.available)$('#segmentLiveStatus').textContent=`All ${state.next} processed previews displayed.`;
  }catch(error){
    if(!state.stopped){state.failed=true;$('#segmentLiveStatus').textContent='Preview stopped: '+error.message+'. Processing and mask saving can continue.';}
  }finally{state.playing=false}
}
function segmentFormatDuration(seconds){
  const minutes=Math.ceil(seconds/60),hours=Math.floor(minutes/60),remaining=minutes%60;
  if(seconds<60)return 'less than a minute';
  return hours ? `${hours} hr ${remaining} min` : `${minutes} min`;
}
function segmentUpdateLoadProgress(info, message, history){
  const stage=info?.stage || (/^Loading SAM[23] model/.test(message)?'initializing':null);
  if(!stage)return;
  const progress=$('#segmentProgress'),detail=$('#segmentProgressText');
  $('#segmentProgressSection').hidden=false;
  if(stage==='download' && Number.isFinite(info?.bytes_total) && info.bytes_total>0){
    const downloaded=info.bytes_downloaded||0,total=info.bytes_total,now=performance.now();
    if(history.started===null||downloaded<history.initial){history.started=now;history.initial=downloaded;}
    const elapsed=(now-history.started)/1000,bytes=downloaded-history.initial;
    const remaining=elapsed>0&&bytes>0?segmentFormatDuration((total-downloaded)*elapsed/bytes):'calculating…';
    const percent=Math.min(100,downloaded/total*100);progress.value=percent;
    detail.textContent=`Model download: ${percent.toFixed(1)}% · ${(downloaded/1e9).toFixed(2)} of ${(total/1e9).toFixed(2)} GB · Estimated remaining: ${remaining}`;
  }else{
    progress.removeAttribute('value');
    detail.textContent=stage==='download'?'Downloading model; total size is not available yet.':stage==='checking'?'Checking the local model cache…':stage==='preparing'?'Preparing the video and prompts; percentage and remaining time are unavailable.':'Loading the model onto the GPU; percentage and remaining time are unavailable.';
  }
}
function segmentUpdateProgress(message, history){
  const match=message.match(/^(Processed|Finding similar PDMS:) (\d+) of (\d+) frames/);
  if(!match)return;
  const stage=match[1],completed=Number(match[2]),total=Number(match[3]);
  if(history.stage!==stage){history.stage=stage;history.startTime=null;}
  if(!total)return;
  const now=performance.now();
  if(history.startTime===null || completed<history.startCount){history.startTime=now;history.startCount=completed;}
  const percent=Math.min(100,completed/total*100);
  $('#segmentProgressSection').hidden=false;
  $('#segmentProgress').value=percent;
  const frames=completed-history.startCount,elapsed=(now-history.startTime)/1000;
  const estimate=frames>0 && elapsed>0 ? segmentFormatDuration((total-completed)*elapsed/frames) : 'calculating…';
  $('#segmentProgressText').textContent=completed>=total ? '100% · Finishing this stage…' : `${percent.toFixed(1)}% · Estimated processing time remaining: ${estimate}`;
}
$('#segmentRun').onclick=async()=>{const status=$('#segmentStatus'),button=$('#segmentRun');const progressHistory={startTime:null,startCount:0,stage:null},loadHistory={started:null,initial:0};segmentStopPreview();$('#segmentLive').hidden=true;$('#segmentProgressSection').hidden=true;$('#segmentProgress').value=0;button.disabled=true;segmentBusy=true;$('#segmentFile').disabled=true;$('#segmentChooseFrame').disabled=true;$('#segmentRefresh').disabled=true;$('#segmentCancel').hidden=false;$('#segmentDownload').disabled=true;$('#segmentSaveMasks').disabled=true;$('#segmentOverlayDownload').disabled=true;$('#segmentOverlaySave').disabled=true;$('#segmentOverlayOption').disabled=true;$('#segmentResolution').disabled=true;$('#segmentModel').disabled=true;$('#segmentSimilarPdms').disabled=true;segmentResult=null;segmentOverlayUrl=null;segmentClearOverlayPreview();try{status.textContent='Uploading video to the local service…';const f=await(await dir.getFileHandle($('#segmentFile').value)).getFile(),data=new FormData();data.append('video',f);data.append('marks',JSON.stringify(segmentMarks));data.append('frame_index',String(segmentFrameIndex));data.append('create_overlay',String($('#segmentOverlayOption').checked));data.append('resolution_percent',$('#segmentResolution').value);data.append('model_name',$('#segmentModel').value);data.append('pdms_boxes',JSON.stringify(segmentBoxes));const response=await fetch(segmentApi+'/jobs',{method:'POST',body:data});if(!response.ok)throw Error(await response.text());const job=await response.json();segmentJob=job.id;const previewState=segmentPreviewState={job:job.id,next:0,available:0,playing:false,stopped:false,finished:false,failed:false,url:null};while(true){await new Promise(r=>setTimeout(r,1000));const res=await fetch(segmentApi+'/jobs/'+segmentJob);if(!res.ok)throw Error('Local service stopped responding.');const state=await res.json();status.textContent=state.message;segmentUpdateLoadProgress(state.load_progress,state.message,loadHistory);segmentUpdateProgress(state.message,progressHistory);if(state.state==='done'&&!$('#segmentProgressSection').hidden){$('#segmentProgress').value=100;$('#segmentProgressText').textContent='100% · Complete'};if(!previewState.failed)segmentQueuePreview(previewState,state.preview_count);if(state.state==='done'){previewState.finished=true;if(!previewState.failed)segmentQueuePreview(previewState,state.preview_count);if(previewState.next>=previewState.available&&!previewState.playing&&!previewState.failed&&previewState.next)$('#segmentLiveStatus').textContent=`All ${previewState.next} processed previews displayed.`;segmentResult=segmentApi+'/jobs/'+segmentJob+'/result';$('#segmentDownload').disabled=false;$('#segmentSaveMasks').disabled=false;if(state.overlay_available){segmentOverlayUrl=segmentApi+'/jobs/'+segmentJob+'/overlay';const preview=$('#segmentOverlayPreview');preview.src=segmentOverlayUrl;$('#segmentOverlayPreviewSection').hidden=false;preview.load();$('#segmentOverlayDownload').disabled=false;$('#segmentOverlaySave').disabled=false}break}if(state.state==='error'||state.state==='cancelled'){$('#segmentProgressSection').hidden=true;break}}}catch(e){status.textContent='Could not run segmentation: '+e.message+'. Check that the local service is running.'}finally{segmentJob=null;segmentBusy=false;$('#segmentCancel').hidden=true;$('#segmentFile').disabled=false;$('#segmentChooseFrame').disabled=false;$('#segmentRefresh').disabled=false;$('#segmentOverlayOption').disabled=false;$('#segmentResolution').disabled=false;$('#segmentModel').disabled=false;$('#segmentSimilarPdms').disabled=false;button.disabled=!(segmentMarks.length||segmentBoxes.length)}};
$('#segmentDownload').onclick=()=>{if(segmentResult){const a=document.createElement('a');a.href=segmentResult;a.download='sam2-masks.zip';a.click()}};

$('#segmentOverlayDownload').onclick=()=>{if(segmentOverlayUrl){const a=document.createElement('a');a.href=segmentOverlayUrl;a.download=(segmentFileObject?.name.replace(/\.[^.]+$/, '')||'video')+'_sam2_overlay.mp4';a.click()}};
$('#segmentOverlaySave').onclick=async()=>{
  if(!segmentOverlayUrl||!dir)return;
  const button=$('#segmentOverlaySave'),status=$('#segmentStatus');button.disabled=true;
  try{
    status.textContent='Saving overlay video…';
    const response=await fetch(segmentOverlayUrl);if(!response.ok)throw Error('Could not retrieve the overlay video.');
    const name=await uniqueName(dir,(segmentFileObject?.name.replace(/\.[^.]+$/, '')||'video')+'_sam2_overlay.mp4');
    const handle=await dir.getFileHandle(name,{create:true}),writer=await handle.createWritable();
    try{await writer.write(await response.blob());await writer.close()}catch(error){try{await writer.abort()}catch{}throw error}
    status.textContent=`Saved “${name}” to ${dir.name}.`;
  }catch(error){status.textContent='Could not save overlay video: '+error.message}
  finally{button.disabled=!segmentOverlayUrl}
};

$('#segmentSaveMasks').onclick=async()=>{
  if(!segmentResult||!dir||!segmentFileObject)return;
  const button=$('#segmentSaveMasks');button.disabled=true;
  try{
    $('#segmentStatus').textContent='Saving masks to the connected folder…';
    const response=await fetch(segmentResult);if(!response.ok)throw Error('Could not retrieve the masks.');
    const name=await uniqueName(dir,segmentFileObject.name+'.sam2.zip');
    const handle=await dir.getFileHandle(name,{create:true}),writer=await handle.createWritable();
    try{await writer.write(await response.blob());await writer.close()}catch(error){try{await writer.abort()}catch{}throw error}
    $('#segmentStatus').textContent=`Saved “${name}”. It is available in Track SAM.`;
  }catch(error){$('#segmentStatus').textContent='Could not save masks: '+error.message}
  finally{button.disabled=!segmentResult}
};
