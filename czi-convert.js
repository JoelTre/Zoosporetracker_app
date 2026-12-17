let cziConvertListVersion=0, cziConvertBusy=false;
function formatCziRemaining(seconds) {
  const remaining=Math.max(0,Math.ceil(seconds));
  if(remaining<60)return `${remaining} sec`;
  const minutes=Math.floor(remaining/60),secs=remaining%60;
  if(minutes<60)return `${minutes} min ${secs} sec`;
  return `${Math.floor(minutes/60)} hr ${minutes%60} min`;
}
async function refreshCziConvertFiles() {
  const version=++cziConvertListVersion, folder=dir, select=$('#cziConvertFile'), previous=select.value;
  select.replaceChildren(new Option(folder?'Loading CZI recordings…':'Connect a folder to see CZI recordings',''));
  select.disabled=true; $('#createCziVideo').disabled=true;
  if(!folder)return;
  try {
    const entries=[];
    for await(const entry of folder.values()) if(entry.kind==='file' && /\.czi$/i.test(entry.name)) entries.push(entry);
    const files=await Promise.all(entries.map(async entry=>({name:entry.name,modified:(await entry.getFile()).lastModified})));
    if(version!==cziConvertListVersion || folder!==dir)return;
    files.sort((a,b)=>b.modified-a.modified || a.name.localeCompare(b.name));
    select.replaceChildren(new Option(files.length?'Select a CZI recording':'No CZI recordings in this folder',''));
    for(const file of files)select.add(new Option(file.name,file.name));
    if(files.some(file=>file.name===previous))select.value=previous;
    select.disabled=!files.length || cziConvertBusy; $('#createCziVideo').disabled=!select.value || cziConvertBusy;
    $('#cziConvertStatus').textContent=select.value?'Ready to create video.':files.length?'Select a CZI recording to get started.':'No CZI recordings in the connected folder.';
  } catch(e) { if(version===cziConvertListVersion && folder===dir){select.replaceChildren(new Option('Could not read folder',''));$('#cziConvertStatus').textContent='Could not read the folder: '+e.message} }
}
$('#refreshCziConvert').onclick=refreshCziConvertFiles;
$('#cziConvertFile').onchange=()=>{$('#createCziVideo').disabled=!$('#cziConvertFile').value||cziConvertBusy;$('#cziConvertStatus').textContent=$('#cziConvertFile').value?'Ready to create video.':'Select a CZI recording to get started.'};
$('#createCziVideo').onclick=async()=>{
  const folder=dir, name=$('#cziConvertFile').value, status=$('#cziConvertStatus');
  if(!folder || !name || cziConvertBusy)return;
  cziConvertBusy=true; let cancelled=false, output, writer, outName, created=false;
  const controls=[$('#cziConvertFile'),$('#refreshCziConvert'),$('#createCziVideo'),$('#connect')],cancel=$('#cancelCziVideo');
  controls.forEach(x=>x.disabled=true);cancel.hidden=false;cancel.disabled=false;
  cancel.onclick=()=>{cancelled=true;cancel.disabled=true;status.textContent='Cancelling…'};
  const check=()=>{if(cancelled)throw new DOMException('Cancelled','AbortError')};
  try {
    status.textContent='Reading CZI recording…';
    const file=await(await folder.getFileHandle(name)).getFile(), frames=await readCziFrames(file,()=>!cancelled);check();
    if(frames.length<2)throw new Error('At least two timestamped frames are needed to determine video timing.');
    const origin=frames[0].timestamp, times=frames.map(f=>(f.timestamp-origin)/1000);
    if(!Number.isFinite(origin) || times.some((t,i)=>!Number.isFinite(t)||(i>0&&t<=times[i-1])))throw new Error('Frame timestamps are missing or not strictly increasing.');
    const width=frames[0].w,height=frames[0].h, m=await import('./mediabunny.mjs');check();
    if(!await m.canEncodeVideo('vp9',{width,height,bitrate:20000000}))throw new Error('This browser cannot encode VP9 at these dimensions.');
    check();outName=await uniqueName(folder,name.replace(/\.czi$/i,'')+'_video.webm');check();
    const handle=await folder.getFileHandle(outName,{create:true});created=true;writer=await handle.createWritable();
    output=new m.Output({format:new m.WebMOutputFormat(),target:new m.StreamTarget(writer)});
    const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
    const ctx=canvas.getContext('2d',{alpha:false}), source=new m.CanvasSource(canvas,{codec:'vp9',bitrate:20000000});
    output.addVideoTrack(source);await output.start();
    const intervals=times.slice(1).map((t,i)=>t-times[i]).sort((a,b)=>a-b), lastDuration=intervals[Math.floor(intervals.length/2)];
    const encodingStart=performance.now();
    for(let i=0;i<frames.length;i++) {
      check();const frame=frames[i], bytes=new Uint8Array(await file.slice(frame.data,frame.data+frame.size).arrayBuffer());check();
      if(bytes.length!==frame.size)throw new Error(`Could not read frame ${i+1}.`);
      const raw=new DataView(bytes.buffer), image=ctx.createImageData(width,height);let min=Infinity,max=-Infinity;
      for(let j=0;j<width*height;j++){const v=frame.pixel===1?raw.getUint16(j*2,true):bytes[j];if(v<min)min=v;if(v>max)max=v}
      const scale=max>min?255/(max-min):0;
      for(let j=0;j<width*height;j++){const v=frame.pixel===1?raw.getUint16(j*2,true):bytes[j],p=j*4,c=Math.round((v-min)*scale);image.data[p]=image.data[p+1]=image.data[p+2]=c;image.data[p+3]=255}
      ctx.putImageData(image,0,0);await source.add(times[i],i+1<times.length?times[i+1]-times[i]:lastDuration);
      if(i%10===0 || i===frames.length-1){
        const done=i+1, percentage=Math.floor(done/frames.length*100), remaining=(performance.now()-encodingStart)/1000/done*(frames.length-done);
        status.textContent=`Creating video: ${done} / ${frames.length} frames (${percentage}%) · ${formatCziRemaining(remaining)} remaining (estimated)`;
        await new Promise(resolve=>setTimeout(resolve,0));
      }
    }
    check();status.textContent='Finishing video…';await output.finalize();writer=null;created=false;
    status.textContent=`Saved “${outName}” in ${folder.name}. The original CZI was kept.`;
    await Promise.allSettled([refreshFiles(),refreshEditFiles(),refreshVideoTrackFiles(),refreshProcessFiles()]);
  } catch(e) {
    if(output?.state==='started')try{await output.cancel()}catch{}
    if(writer)try{await writer.abort()}catch{}
    if(created && outName)try{await folder.removeEntry(outName)}catch{}
    status.textContent=cancelled?'Video creation cancelled.':'Could not create video: '+e.message;
  } finally {
    cziConvertBusy=false;cancel.hidden=true;cancel.onclick=null;controls.forEach(x=>x.disabled=false);
    $('#cziConvertFile').disabled=$('#cziConvertFile').options.length<=1;$('#createCziVideo').disabled=!$('#cziConvertFile').value;
  }
};
