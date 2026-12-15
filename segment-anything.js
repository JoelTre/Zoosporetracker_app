const segmentApi='http://127.0.0.1:8765';
let segmentMarks=[],segmentUrl=null,segmentResult=null,segmentVersion=0,segmentJob=null,segmentOverlayUrl=null,segmentFrameIndex=null,segmentFileObject=null,segmentBusy=false;
async function refreshSegmentFiles(){
 const v=++segmentVersion,folder=dir,s=$('#segmentFile'),old=s.value;s.replaceChildren(new Option(folder?'Loading videos…':'Connect a folder to see videos',''));s.disabled=true;
 if(!folder)return;
 try{const files=[];for await(const e of folder.values())if(e.kind==='file'&&/\.(webm|mp4|mov|mkv|ogv)$/i.test(e.name))files.push(e.name);if(v!==segmentVersion||folder!==dir)return;files.sort((a,b)=>a.localeCompare(b));s.replaceChildren(new Option(files.length?'Select a video':'No videos in this folder',''));for(const n of files)s.add(new Option(n,n));if(files.includes(old))s.value=old;s.disabled=!files.length;if(!s.value)segmentClear();}catch(e){$('#segmentStatus').textContent='Could not read folder: '+e.message}
}
function segmentClear(){segmentMarks=[];segmentFrameIndex=null;segmentFileObject=null;segmentResult=null;segmentOverlayUrl=null;$('#segmentDownload').disabled=true;$('#segmentSaveMasks').disabled=true;$('#segmentOverlayDownload').disabled=true;$('#segmentOverlaySave').disabled=true;$('#segmentRun').disabled=true;$('#segmentChooseFrame').disabled=true;$('#segmentLive').hidden=true;$('#segmentProgressSection').hidden=true;const c=$('#segmentCanvas');c.width=c.height=0;c._frame=null;const video=$('#segmentVideo');video.pause();video.removeAttribute('src');video.load();if(segmentUrl)URL.revokeObjectURL(segmentUrl);segmentUrl=null}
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
    segmentFrameIndex = selected.index; segmentMarks = []; segmentResult = null; segmentOverlayUrl = null;
    $('#segmentOverlayDownload').disabled = true; $('#segmentOverlaySave').disabled = true;
    $('#segmentDownload').disabled = true; $('#segmentSaveMasks').disabled=true; $('#segmentLive').hidden = true;
    $('#segmentStatus').textContent = `Frame ${segmentFrameIndex + 1} selected. Click the objects to follow.`;
  } catch (e) {
    segmentFrameIndex = null;
    $('#segmentStatus').textContent = 'Could not select frame: ' + e.message;
  } finally { button.disabled = false; $('#segmentFile').disabled = false; }
};
function segmentDraw(){const c=$('#segmentCanvas'),ctx=c.getContext('2d');if(!c._frame)return;ctx.putImageData(c._frame,0,0);for(const [i,p] of segmentMarks.entries()){ctx.fillStyle=p.class==='zoospore'?'#00e1e1':'#ff9b36';ctx.beginPath();ctx.arc(p.x,p.y,Math.max(3,c.width/250),0,Math.PI*2);ctx.fill();ctx.font=`bold ${Math.max(12,c.width/70)}px sans-serif`;ctx.fillText(String(i+1),p.x+5,p.y-5)}$('#segmentRun').disabled=!segmentMarks.length}
$('#segmentCanvas').onclick=e=>{const c=e.currentTarget;if(!c.width||segmentFrameIndex===null||segmentBusy)return;const r=c.getBoundingClientRect();segmentMarks.push({x:(e.clientX-r.left)*c.width/r.width,y:(e.clientY-r.top)*c.height/r.height,class:$('#segmentClass').value});segmentDraw()};
$('#segmentUndo').onclick=()=>{if(segmentBusy)return;segmentMarks.pop();segmentDraw()};
$('#segmentCancel').onclick=async()=>{if(segmentJob)try{await fetch(segmentApi+'/jobs/'+segmentJob+'/cancel',{method:'POST'})}catch{}$('#segmentStatus').textContent='Cancellation requested…'};
function segmentFormatDuration(seconds){
  const minutes=Math.ceil(seconds/60),hours=Math.floor(minutes/60),remaining=minutes%60;
  if(seconds<60)return 'less than a minute';
  return hours ? `${hours} hr ${remaining} min` : `${minutes} min`;
}
function segmentUpdateProgress(message, history){
  const match=message.match(/Processed (\d+) of (\d+) frames/);
  if(!match)return;
  const completed=Number(match[1]),total=Number(match[2]);
  if(!total)return;
  const now=performance.now();
  if(history.startTime===null || completed<history.startCount){history.startTime=now;history.startCount=completed;}
  const percent=Math.min(100,completed/total*100);
  $('#segmentProgressSection').hidden=false;
  $('#segmentProgress').value=percent;
  const frames=completed-history.startCount,elapsed=(now-history.startTime)/1000;
  const estimate=frames>0 && elapsed>0 ? segmentFormatDuration((total-completed)*elapsed/frames) : 'calculating…';
  $('#segmentProgressText').textContent=completed>=total ? '100% · Preparing download…' : `${percent.toFixed(1)}% · Estimated processing time remaining: ${estimate}`;
}
$('#segmentRun').onclick=async()=>{const status=$('#segmentStatus'),button=$('#segmentRun');const progressHistory={startTime:null,startCount:0};$('#segmentProgressSection').hidden=true;$('#segmentProgress').value=0;button.disabled=true;segmentBusy=true;$('#segmentFile').disabled=true;$('#segmentChooseFrame').disabled=true;$('#segmentRefresh').disabled=true;$('#segmentCancel').hidden=false;$('#segmentDownload').disabled=true;$('#segmentSaveMasks').disabled=true;$('#segmentOverlayDownload').disabled=true;$('#segmentOverlaySave').disabled=true;$('#segmentOverlayOption').disabled=true;$('#segmentResolution').disabled=true;segmentResult=null;segmentOverlayUrl=null;try{status.textContent='Uploading video to the local service…';const f=await(await dir.getFileHandle($('#segmentFile').value)).getFile(),data=new FormData();data.append('video',f);data.append('marks',JSON.stringify(segmentMarks));data.append('frame_index',String(segmentFrameIndex));data.append('create_overlay',String($('#segmentOverlayOption').checked));data.append('resolution_percent',$('#segmentResolution').value);const response=await fetch(segmentApi+'/jobs',{method:'POST',body:data});if(!response.ok)throw Error(await response.text());const job=await response.json();segmentJob=job.id;while(true){await new Promise(r=>setTimeout(r,1000));const res=await fetch(segmentApi+'/jobs/'+segmentJob);if(!res.ok)throw Error('Local service stopped responding.');const state=await res.json();status.textContent=state.message;segmentUpdateProgress(state.message,progressHistory);if(state.state==='done'&&!$('#segmentProgressSection').hidden)$('#segmentProgressText').textContent='100% · Complete';if(state.preview_version){$('#segmentLive').hidden=false;$('#segmentLiveImage').src=segmentApi+'/jobs/'+segmentJob+'/preview?v='+state.preview_version}if(state.state==='done'){segmentResult=segmentApi+'/jobs/'+segmentJob+'/result';$('#segmentDownload').disabled=false;$('#segmentSaveMasks').disabled=false;if(state.overlay_available){segmentOverlayUrl=segmentApi+'/jobs/'+segmentJob+'/overlay';$('#segmentOverlayDownload').disabled=false;$('#segmentOverlaySave').disabled=false}break}if(state.state==='error'||state.state==='cancelled')break}}catch(e){status.textContent='Could not run SAM 2: '+e.message+'. Check that the local service is running.'}finally{segmentJob=null;segmentBusy=false;$('#segmentCancel').hidden=true;$('#segmentFile').disabled=false;$('#segmentChooseFrame').disabled=false;$('#segmentRefresh').disabled=false;$('#segmentOverlayOption').disabled=false;$('#segmentResolution').disabled=false;button.disabled=!segmentMarks.length}};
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
