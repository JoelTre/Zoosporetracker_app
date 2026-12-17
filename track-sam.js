let trackSamPairs=[],trackSamJob=null,trackSamResult=null,trackSamVersion=0,trackSamBusy=false;
// Read only the ZIP directory and manifest, not the much larger mask images.
async function trackSamInspectArchive(file, videoName){
  const tailStart=Math.max(0,file.size-65557),tail=new Uint8Array(await file.slice(tailStart).arrayBuffer()),view=new DataView(tail.buffer);
  let end=-1;
  for(let i=tail.length-22;i>=0;i--)if(view.getUint32(i,true)===0x06054b50 && i+22+view.getUint16(i+20,true)===tail.length){end=i;break}
  if(end<0)throw Error('Not a supported ZIP archive.');
  const size=view.getUint32(end+12,true),offset=view.getUint32(end+16,true);
  if(size===0xffffffff||offset===0xffffffff||size>16*1024*1024||offset+size>file.size)throw Error('ZIP directory is unsupported or too large.');
  const bytes=new Uint8Array(await file.slice(offset,offset+size).arrayBuffer()),directory=new DataView(bytes.buffer);let entry=null;
  for(let i=0;i+46<=bytes.length;){
    if(directory.getUint32(i,true)!==0x02014b50)throw Error('Invalid ZIP directory.');
    const nameLen=directory.getUint16(i+28,true),extra=directory.getUint16(i+30,true),comment=directory.getUint16(i+32,true),next=i+46+nameLen+extra+comment;
    if(next>bytes.length)throw Error('Invalid ZIP entry.');
    if(new TextDecoder().decode(bytes.subarray(i+46,i+46+nameLen))==='manifest.json')entry={method:directory.getUint16(i+10,true),compressed:directory.getUint32(i+20,true),uncompressed:directory.getUint32(i+24,true),offset:directory.getUint32(i+42,true)};
    i=next;
  }
  if(!entry||entry.compressed>100*1024*1024||entry.uncompressed>300*1024*1024)throw Error('Missing or oversized manifest.');
  const local=new DataView(await file.slice(entry.offset,entry.offset+30).arrayBuffer());
  if(local.byteLength<30||local.getUint32(0,true)!==0x04034b50)throw Error('Invalid ZIP entry.');
  const start=entry.offset+30+local.getUint16(26,true)+local.getUint16(28,true);
  if(start+entry.compressed>file.size)throw Error('Invalid ZIP entry length.');
  let data=file.slice(start,start+entry.compressed);
  if(entry.method===8)data=new Response(data.stream().pipeThrough(new DecompressionStream('deflate-raw')));
  else if(entry.method!==0)throw Error('Unsupported manifest compression.');
  const manifest=JSON.parse(await data.text());
  if(manifest.schema_version!==2||manifest.source_filename!==videoName||!Array.isArray(manifest.frames)||manifest.frame_count!==manifest.frames.length||!Array.isArray(manifest.objects)||!manifest.objects.some(o=>o.class==='pdms')||typeof manifest.source_sha256!=='string')throw Error('Manifest does not contain the required source and marked objects.');
  return true;
}
async function refreshTrackSamFiles(){
  if(trackSamBusy)return;
  const version=++trackSamVersion, folder=dir, select=$('#trackSamFile'), previous=select.value;
  select.replaceChildren(new Option(folder?'Looking for videos and masks…':'Connect a folder to see videos',''));select.disabled=true;$('#trackSamRun').disabled=true;
  if(!folder)return;
  try{
    const files=[];for await(const entry of folder.values())if(entry.kind==='file')files.push(entry.name);
    if(version!==trackSamVersion||folder!==dir)return;
    const videos=files.filter(name=>/\.(webm|mp4|mov|mkv|ogv)$/i.test(name)).sort((a,b)=>a.localeCompare(b));
    const pairs=[];let rejected=0;
    for(const video of videos){
      const prefix=video+'.sam2';
      for(const archive of files)if(archive.startsWith(prefix)&&/^(?:_\d+)?\.zip$/i.test(archive.slice(prefix.length))){
        try{await trackSamInspectArchive(await(await folder.getFileHandle(archive)).getFile(),video);pairs.push({video,archive})}catch(error){rejected++;console.warn('Skipped SAM archive:',archive,error)}
        if(version!==trackSamVersion||folder!==dir)return;
      }
    }
    trackSamPairs=pairs;select.replaceChildren(new Option(pairs.length?'Select a video and masks':'No paired SAM masks found',''));
    for(const pair of pairs){const value=JSON.stringify(pair);select.add(new Option(`${pair.video} — ${pair.archive}`,value));}
    if(pairs.some(pair=>JSON.stringify(pair)===previous))select.value=previous;
    select.disabled=!pairs.length;$('#trackSamRun').disabled=!select.value;
    $('#trackSamStatus').textContent=pairs.length?'Select a video and its SAM masks.':rejected?'No usable paired masks found. Check that the archive contains a PDMS object.':'Save masks to this folder from the Segment anything tab first.';
  }catch(error){$('#trackSamStatus').textContent='Could not read the folder: '+error.message}
}
$('#trackSamRefresh').onclick=refreshTrackSamFiles;
function trackSamClearPreview(){clearSamTrackedVideo();$('#sam_trackingResults').classList.add('hidden');const video=$('#trackSamPreview');video.pause();video.removeAttribute('src');video.load();video.hidden=true}
$('#trackSamFile').onchange=()=>{trackSamClearPreview();$('#trackSamRun').disabled=!$('#trackSamFile').value;trackSamResult=null;$('#trackSamDownload').disabled=true;$('#trackSamSave').disabled=true;};
$('#trackSamCancel').onclick=async()=>{if(trackSamJob){try{await fetch(segmentApi+'/jobs/'+trackSamJob+'/cancel',{method:'POST'});$('#trackSamStatus').textContent='Cancellation requested…'}catch(error){$('#trackSamStatus').textContent='Could not request cancellation: '+error.message}}};
$('#trackSamRun').onclick=async()=>{
  if(!dir||!$('#trackSamFile').value)return;
  const pair=JSON.parse($('#trackSamFile').value),status=$('#trackSamStatus');trackSamBusy=true;trackSamResult=null;trackSamClearPreview();
  $('#trackSamRun').disabled=true;$('#trackSamFile').disabled=true;$('#trackSamRefresh').disabled=true;$('#trackSamCancel').hidden=false;$('#trackSamDownload').disabled=true;$('#trackSamSave').disabled=true;
  try{
    status.textContent='Sending video and masks to the local service…';
    const video=await(await dir.getFileHandle(pair.video)).getFile(),masks=await(await dir.getFileHandle(pair.archive)).getFile(),form=new FormData();
    form.append('video',video);form.append('masks',masks);
    const response=await fetch(segmentApi+'/tracking-jobs',{method:'POST',body:form});if(!response.ok)throw Error(await response.text());
    trackSamJob=(await response.json()).id;
    while(true){
      await new Promise(resolve=>setTimeout(resolve,1000));
      const r=await fetch(segmentApi+'/jobs/'+trackSamJob);if(!r.ok)throw Error('Local service stopped responding.');
      const state=await r.json();status.textContent=state.message;
      if(state.state==='done'){const preview=$('#trackSamPreview');preview.src=segmentApi+'/jobs/'+trackSamJob+'/tracking-video';preview.hidden=false;preview.load();trackSamResult={url:segmentApi+'/jobs/'+trackSamJob+'/result',name:pair.video+'.sam-tracking.zip'};$('#trackSamDownload').disabled=false;$('#trackSamSave').disabled=false;try{const measurementsResponse=await fetch(segmentApi+'/jobs/'+trackSamJob+'/tracking-measurements');if(!measurementsResponse.ok)throw Error('Measurements unavailable.');const data=await measurementsResponse.json();const {rows,tracks}=samMeasurementRows(data);if(!tracks.length)break;const videoResponse=await fetch(preview.src);if(!videoResponse.ok)throw Error('Stabilized video unavailable.');const stabilized=new File([await videoResponse.blob()],pair.video.replace(/\.[^.]+$/,'')+'_stabilized.mp4',{type:'video/mp4'});if(preview.readyState<1)await new Promise((resolve,reject)=>{preview.addEventListener('loadedmetadata',resolve,{once:true});preview.addEventListener('error',()=>reject(Error('Could not read stabilized video dimensions.')),{once:true})});setupSamTrackedVideo(stabilized,rows,tracks,preview.videoWidth,preview.videoHeight);showSamTrackingResults(rows,tracks,{});}catch(error){status.textContent+=' Could not load track measurements: '+error.message}break}
      if(state.state==='error'||state.state==='cancelled')break;
    }
  }catch(error){status.textContent='Could not track SAM video: '+error.message}
  finally{trackSamJob=null;trackSamBusy=false;$('#trackSamCancel').hidden=true;$('#trackSamFile').disabled=false;$('#trackSamRefresh').disabled=false;$('#trackSamRun').disabled=!$('#trackSamFile').value}
};
$('#trackSamDownload').onclick=()=>{if(trackSamResult){const a=document.createElement('a');a.href=trackSamResult.url;a.download=trackSamResult.name;a.click()}};
$('#trackSamSave').onclick=async()=>{
  if(!trackSamResult||!dir)return;const button=$('#trackSamSave');button.disabled=true;
  try{
    $('#trackSamStatus').textContent='Saving tracking results…';const response=await fetch(trackSamResult.url);if(!response.ok)throw Error('Could not retrieve tracking results.');
    const name=await uniqueName(dir,trackSamResult.name),handle=await dir.getFileHandle(name,{create:true}),writer=await handle.createWritable();
    try{await writer.write(await response.blob());await writer.close()}catch(error){try{await writer.abort()}catch{}throw error}
    $('#trackSamStatus').textContent=`Saved “${name}” to ${dir.name}.`;
  }catch(error){$('#trackSamStatus').textContent='Could not save tracking results: '+error.message}
  finally{button.disabled=!trackSamResult}
};

let samTrackedVideoUrl=null;
function clearSamTrackedVideo(){if(samTrackedVideoUrl)URL.revokeObjectURL(samTrackedVideoUrl);samTrackedVideoUrl=null;const video=$('#sam_trackedVideoPreview');video.removeAttribute('src');video.style.display='none';$('#sam_downloadTrackedVideo').disabled=true;$('#sam_saveTrackedVideo').disabled=true;$('#sam_trackedVideoStatus').textContent=''}
function setupSamTrackedVideo(file,rows,tracks,videoWidth,videoHeight){const select=$('#sam_trackedVideoSelect'),button=$('#sam_createTrackedVideo'),download=$('#sam_downloadTrackedVideo'),status=$('#sam_trackedVideoStatus');select.replaceChildren();for(const track of tracks)select.add(new Option('Track '+track.id,track.id));button.disabled=!tracks.length;const widthInput=$('#sam_trackWidth'),heightInput=$('#sam_trackHeight');const updateDefaults=()=>{const items=rows.filter(r=>r.id===Number(select.value)&&r.left!=null);const maxWidth=items.reduce((v,r)=>Math.max(v,r.right-r.left+1),1),maxHeight=items.reduce((v,r)=>Math.max(v,r.bottom-r.top+1),1);widthInput.max=videoWidth;heightInput.max=videoHeight;widthInput.value=Math.min(videoWidth,Math.max(2,Math.ceil(maxWidth*4/2)*2));heightInput.value=Math.min(videoHeight,Math.max(2,Math.ceil(maxHeight*4/2)*2))};select._samDimensionUpdate&&select.removeEventListener('change',select._samDimensionUpdate);select._samDimensionUpdate=updateDefaults;select.addEventListener('change',updateDefaults);updateDefaults();button.onclick=async()=>{const width=Number(widthInput.value),height=Number(heightInput.value);if(!Number.isInteger(width)||!Number.isInteger(height)||width<2||height<2||width%2||height%2||width>videoWidth||height>videoHeight){status.textContent='Enter even dimensions of at least 2 pixels, no larger than the stabilized video.';return}const id=Number(select.value),measurements=rows.filter(r=>r.id===id&&r.left!=null);if(!measurements.length){status.textContent='No detected bounding boxes for this track.';return}clearSamTrackedVideo();button.disabled=true;select.disabled=true;let input,output;try{status.textContent='Preparing tracked video…';const m=await import('./mediabunny.mjs');input=new m.Input({formats:m.ALL_FORMATS,source:new m.BlobSource(file)});const track=await input.getPrimaryVideoTrack();if(!track||!await track.canDecode())throw new Error('Cannot decode the original video.');const sink=new m.CanvasSink(track,{poolSize:1}),target=new m.BufferTarget();output=new m.Output({format:new m.WebMOutputFormat(),target});const byFrame=new Map(rows.filter(r=>r.id===id).map(r=>[r.frame,r]));const first=measurements[0].frame,last=measurements[measurements.length-1].frame;let frameIndex=0,count=0,canvas,ctx,source,firstTime,lastPosition;for await(const frame of sink.canvases()){if(frameIndex>last)break;const row=byFrame.get(frameIndex++);if(frameIndex-1<first)continue;if(!canvas){canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;ctx=canvas.getContext('2d');source=new m.CanvasSource(canvas,{codec:'vp9',bitrate:m.QUALITY_HIGH});output.addVideoTrack(source);await output.start();firstTime=frame.timestamp}if(row&&row.left!=null)lastPosition={x:(row.left+row.right+1)/2,y:(row.top+row.bottom+1)/2};if(!lastPosition)continue;const x=lastPosition.x-canvas.width/2,y=lastPosition.y-canvas.height/2;ctx.fillStyle='#000';ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(frame.canvas,-x,-y);await source.add(Math.max(0,frame.timestamp-firstTime),frame.duration);count++;if(count%10===0){status.textContent=`Creating tracked video: ${count} frames…`;await new Promise(resolve=>setTimeout(resolve,0))}}if(!count)throw new Error('No frames were available for this track.');status.textContent='Finishing tracked video…';await output.finalize();const trackedBlob=new Blob([target.buffer],{type:'video/webm'});samTrackedVideoUrl=URL.createObjectURL(trackedBlob);$('#sam_trackedVideoPreview').src=samTrackedVideoUrl;$('#sam_trackedVideoPreview').style.display='block';download.disabled=false;const save=$('#sam_saveTrackedVideo');save.disabled=false;save.onclick=async()=>{const folder=dir,url=samTrackedVideoUrl;if(!folder){status.textContent='Connect a folder before saving.';return}save.disabled=true;try{const name=await uniqueName(folder,'Tracked cell '+id+' '+file.name.replace(/\.[^.]+$/,'')+'.webm');const handle=await folder.getFileHandle(name,{create:true});const writer=await handle.createWritable();try{await writer.write(trackedBlob);await writer.close()}catch(e){try{await writer.abort()}catch{}throw e}if(samTrackedVideoUrl===url)status.textContent='Saved “'+name+'” to '+folder.name+'.'}catch(e){if(samTrackedVideoUrl===url)status.textContent='Could not save tracked video: '+e.message}finally{if(samTrackedVideoUrl===url)save.disabled=false}};download.onclick=()=>{const a=document.createElement('a');a.href=samTrackedVideoUrl;a.download=file.name.replace(/\.[^.]+$/,'')+'_track_'+id+'.webm';a.click()};status.textContent=`Tracked video ready (${canvas.width} × ${canvas.height} pixels, ${count} frames).` }catch(e){if(output&&output.state==='started')try{await output.cancel()}catch{}status.textContent='Could not create tracked video: '+e.message;console.error(e)}finally{input?.dispose();button.disabled=false;select.disabled=false;}}}

function samMeasurementRows(data){
 const rows=[], tracks=new Map(), previous=new Map(), [offsetX,offsetY]=data.canvas_offset;
 for(const frame of data.frames){
  const masks=new Map(frame.mask_objects.map(o=>[o.id,o]));
  for(const object of frame.objects){
   if(object.class!=='zoospore')continue;
   tracks.set(object.id,{id:object.id});
   const point=object.stabilized_xy, mask=masks.get(object.id), box=mask?.bbox_xyxy_exclusive, shift=frame.shift_xy;
   const valid=Array.isArray(point)&&Array.isArray(shift)&&Array.isArray(box)&&box.length===4;
   const row={frame:frame.frame_index,time:frame.time,id:object.id,x:valid?point[0]:null,y:valid?point[1]:null,vx:null,vy:null,speed:null,turningAngle:null,scaled:null,status:valid?'detected':!shift?'no PDMS anchor':'not detected',size:valid?mask.area_pixels:null,aspectRatio:null,left:valid?box[0]-shift[0]+offsetX:null,top:valid?box[1]-shift[1]+offsetY:null,right:valid?box[2]-1-shift[0]+offsetX:null,bottom:valid?box[3]-1-shift[1]+offsetY:null};
   const prev=previous.get(object.id);
   if(valid&&prev&&prev.frame===row.frame-1&&row.time>prev.time){row.vx=(row.x-prev.x)/(row.time-prev.time);row.vy=(row.y-prev.y)/(row.time-prev.time);row.speed=Math.hypot(row.vx,row.vy);if(prev.vx!==null&&prev.vy!==null){const den=Math.hypot(row.vx,row.vy)*Math.hypot(prev.vx,prev.vy);if(den)prev.turningAngle=Math.acos(Math.max(-1,Math.min(1,(-row.vx*prev.vx-row.vy*prev.vy)/den)))*180/Math.PI}}
   previous.set(object.id,row);rows.push(row);
  }
 }
 return {rows,tracks:[...tracks.values()]};
}
