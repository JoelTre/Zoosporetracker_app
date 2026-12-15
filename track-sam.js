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
  if(manifest.schema_version!==2||manifest.source_filename!==videoName||!Array.isArray(manifest.frames)||manifest.frame_count!==manifest.frames.length||!Array.isArray(manifest.objects)||!manifest.objects.some(o=>o.class==='pdms')||!manifest.objects.some(o=>o.class==='zoospore')||typeof manifest.source_sha256!=='string')throw Error('Manifest does not contain the required source and marked objects.');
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
    $('#trackSamStatus').textContent=pairs.length?'Select a video and its SAM masks.':rejected?'No usable paired masks found. Check that the archive contains a PDMS object and a zoospore.':'Save masks to this folder from the Segment anything tab first.';
  }catch(error){$('#trackSamStatus').textContent='Could not read the folder: '+error.message}
}
$('#trackSamRefresh').onclick=refreshTrackSamFiles;
$('#trackSamFile').onchange=()=>{$('#trackSamRun').disabled=!$('#trackSamFile').value;trackSamResult=null;$('#trackSamDownload').disabled=true;$('#trackSamSave').disabled=true;};
$('#trackSamCancel').onclick=async()=>{if(trackSamJob){try{await fetch(segmentApi+'/jobs/'+trackSamJob+'/cancel',{method:'POST'});$('#trackSamStatus').textContent='Cancellation requested…'}catch(error){$('#trackSamStatus').textContent='Could not request cancellation: '+error.message}}};
$('#trackSamRun').onclick=async()=>{
  if(!dir||!$('#trackSamFile').value)return;
  const pair=JSON.parse($('#trackSamFile').value),status=$('#trackSamStatus');trackSamBusy=true;trackSamResult=null;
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
      if(state.state==='done'){trackSamResult={url:segmentApi+'/jobs/'+trackSamJob+'/result',name:pair.video+'.sam-tracking.zip'};$('#trackSamDownload').disabled=false;$('#trackSamSave').disabled=false;break}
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
