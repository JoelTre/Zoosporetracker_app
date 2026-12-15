// Split at missing-frame gaps using packet timestamps, without modifying the source.
let extractListVersion = 0, extractLoadVersion = 0, extracting = false, extractAnalysis = null, extractFolder = null;
async function refreshExtractFiles() {
  const version = ++extractListVersion, folder = dir, select = $('#extractFile'), previous = select.value;
  if (extractFolder !== folder) { extractFolder=folder; extractAnalysis=null; ++extractLoadVersion; $('#extractTimeline').hidden=true; $('#extractResults').replaceChildren(); }
  select.replaceChildren(new Option(folder ? 'Loading videos…' : 'Connect a folder to see videos', ''));
  select.disabled = true; $('#extractStart').disabled = true;
  if (!folder) return;
  try {
    const videos = [];
    for await (const entry of folder.values()) {
      if (entry.kind === 'file' && /\.(webm|mp4|mov|mkv|ogv)$/i.test(entry.name)) videos.push({name:entry.name, modified:(await entry.getFile()).lastModified});
    }
    if (version !== extractListVersion || folder !== dir) return;
    videos.sort((a,b) => b.modified-a.modified || a.name.localeCompare(b.name));
    select.replaceChildren(new Option(videos.length ? 'Select a video' : 'No videos in this folder', ''));
    for (const video of videos) select.add(new Option(video.name, video.name));
    if (videos.some(video => video.name === previous)) select.value = previous;
    else if (previous) { extractAnalysis=null; ++extractLoadVersion; $('#extractTimeline').hidden=true; }
    select.disabled = extracting || !videos.length;
    $('#extractStart').disabled = extracting || !select.value || !extractAnalysis || extractAnalysis.folder !== folder || extractAnalysis.name !== select.value;
  } catch (error) {
    if (version === extractListVersion) $('#extractStatus').textContent = 'Could not read the folder: ' + error.message;
  }
}
$('#refreshExtractFiles').onclick = refreshExtractFiles;
function extractFormatTime(seconds) {
  const whole = Math.floor(Math.max(0, seconds));
  return `${Math.floor(whole/60)}:${String(whole%60).padStart(2,'0')}`;
}
function extractFilename(name, section, index) {
  const base = name.replace(/\.[^.]+$/, ''), suffix = `_good_bit_${String(index+1).padStart(2,'0')}`;
  const match = base.match(/^(.*?)(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})_to_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_\d+h\d+m\d+s_(\d+x\d+)(.*)$/i);
  if (!match) return base + suffix + '.webm';
  const original = new Date(+match[2], +match[3]-1, +match[4], +match[5], +match[6], +match[7]);
  if (!Number.isFinite(original.getTime())) return base + suffix + '.webm';
  const start = new Date(original.getTime()+section.start*1000), end = new Date(original.getTime()+section.end*1000);
  const seconds = Math.max(0, Math.floor(section.end-section.start));
  const duration = `${pad(Math.floor(seconds/3600))}h${pad(Math.floor(seconds%3600/60))}m${pad(seconds%60)}s`;
  return `${match[1]}${dateStamp(start)}_${timeStamp(start)}_to_${dateStamp(end)}_${timeStamp(end)}_${duration}_${match[8]}${match[9]}${suffix}.webm`;
}
async function analyzeExtractFile(file, onProgress, isCurrent) {
  const m = await import('./mediabunny.mjs');
  const input = new m.Input({formats:m.ALL_FORMATS, source:new m.BlobSource(file)});
  const preview = document.createElement('video'), previewUrl = URL.createObjectURL(file);
  let durationHint = 0;
  preview.preload = 'metadata';
  preview.onloadedmetadata = () => { if (Number.isFinite(preview.duration)) durationHint = preview.duration; };
  preview.src = previewUrl;
  try {
    const track = await input.getPrimaryVideoTrack();
    if (!track) throw new Error('This file has no video track.');
    const times = []; let lastUpdate = 0, nextTimelineUpdate = 1, lastPacketEnd = 0;
    onProgress(times, durationHint, true);
    for await (const packet of new m.EncodedPacketSink(track).packets(undefined, undefined, {metadataOnly:true})) {
      if (!isCurrent()) return null;
      if (Number.isFinite(packet.timestamp)) {
        times.push(packet.timestamp);
        lastPacketEnd = Math.max(lastPacketEnd, packet.timestamp + (Number.isFinite(packet.duration) ? packet.duration : 0));
      }
      if (performance.now() - lastUpdate >= 250) {
        lastUpdate = performance.now();
        const redraw = times.length >= nextTimelineUpdate;
        onProgress(times, durationHint, redraw);
        if (redraw) nextTimelineUpdate = Math.max(times.length + 1, times.length * 2);
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    }
    times.sort((a,b) => a-b);
    if (!times.length) throw new Error('No video frames were found.');
    const sections = extractSections(times);
    const duration = Math.max(durationHint, lastPacketEnd, sections[sections.length-1].end);
    return {file, sections, duration};
  } finally { input.dispose(); preview.removeAttribute('src'); preview.load(); URL.revokeObjectURL(previewUrl); }
}
function extractSections(times) {
    const intervals = [];
    for (let i=1; i<times.length; i++) { const d=times[i]-times[i-1]; if (d>0 && d<1) intervals.push(d); }
    intervals.sort((a,b) => a-b);
    const frameLength = intervals.length ? intervals[Math.floor(intervals.length/2)] : 1/30;
    const sections = []; let start=times[0], last=times[0];
    for (let i=1; i<times.length; i++) {
      if (times[i]-last >= 1) { sections.push({start:Math.max(0,start), end:last+frameLength}); start=times[i]; }
      last=times[i];
    }
    sections.push({start:Math.max(0,start), end:last+frameLength});
    return sections;
}
function showExtractTimeline(analysis, checking=false) {
  const bar=$('#extractTimelineBar'), details=$('#extractTimelineDetails'); bar.replaceChildren(); details.replaceChildren();
  let position=0;
  function addSegment(start,end,hasFrames) {
    if (end<=start) return;
    const segment=document.createElement('div'); segment.style.width=((end-start)/analysis.duration*100)+'%';
    segment.style.background=hasFrames?'#16a9a6':'#d97867';
    const description=`${hasFrames?'Frames':'Gap'}: ${extractFormatTime(start)}–${extractFormatTime(end)}`;
    segment.title=description; bar.append(segment);
    const item=document.createElement('li'); item.textContent=description; details.append(item);
  }
  for (const section of analysis.sections) { addSegment(position,section.start,false); addSegment(section.start,section.end,true); position=section.end; }
  if (!checking) addSegment(position,analysis.duration,false);
  $('#extractTimelineEnd').textContent=extractFormatTime(analysis.duration); $('#extractTimeline').hidden=false;
}
$('#extractFile').onchange = async () => {
  const version=++extractLoadVersion, folder=dir, name=$('#extractFile').value;
  extractAnalysis=null; $('#extractTimeline').hidden=true; $('#extractResults').replaceChildren(); $('#extractStart').disabled=true;
  if (!folder || !name) { $('#extractStatus').textContent='Select a video to get started.'; return; }
  $('#extractStatus').textContent='Checking frame timestamps…';
  try {
    const file=await (await folder.getFileHandle(name)).getFile();
    if (version!==extractLoadVersion || folder!==dir) return;
    const analysis=await analyzeExtractFile(file, (times, duration, redraw) => {
      if (version!==extractLoadVersion || folder!==dir) return;
      if (redraw) {
        const sorted=times.slice().sort((a,b)=>a-b);
        const sections=sorted.length ? extractSections(sorted) : [];
        const visibleDuration=Math.max(duration, sections.length ? sections[sections.length-1].end : 0);
        if (visibleDuration > 0) showExtractTimeline({sections,duration:visibleDuration}, true);
      }
      $('#extractStatus').textContent=`Checking frame timestamps… ${times.length.toLocaleString()} frames checked.`;
    }, () => version===extractLoadVersion && folder===dir);
    if (version!==extractLoadVersion || folder!==dir) return;
    extractAnalysis={...analysis,folder,name}; showExtractTimeline(analysis);
    $('#extractStatus').textContent=`Found ${analysis.sections.length} section${analysis.sections.length===1?'':'s'} with frames.`;
    $('#extractStart').disabled=false;
  } catch(error) { if(version===extractLoadVersion) $('#extractStatus').textContent='Could not inspect video: '+error.message; }
};
$('#extractStart').onclick = async () => {
  const folder = dir, name = $('#extractFile').value, status = $('#extractStatus'), results = $('#extractResults');
  if (!folder || !name || extracting || !extractAnalysis) return;
  extracting = true; results.replaceChildren();
  const controls = [$('#extractFile'), $('#refreshExtractFiles'), $('#extractStart'), $('#connect'), $('#connectNew')];
  controls.forEach(control => control.disabled = true);
  let input, output, saved = [];
  try {
    const analysis=extractAnalysis;
    if (!analysis || analysis.folder!==folder || analysis.name!==name) throw new Error('Select the video again to inspect its frames.');
    const {file, sections} = analysis, m = await import('./mediabunny.mjs');
    input = new m.Input({formats:m.ALL_FORMATS, source:new m.BlobSource(file)});
    for (let i=0; i<sections.length; i++) {
      const section=sections[i];
      status.textContent = `Saving section ${i+1} of ${sections.length}…`;
      const target = new m.BufferTarget(); output = new m.Output({format:new m.WebMOutputFormat(), target});
      const conversion = await m.Conversion.init({input, output, trim:{start:section.start,end:section.end}, video:{forceTranscode:true}});
      if (!conversion.isValid || conversion.discardedTracks.length) throw new Error('This browser cannot preserve all tracks in the extracted WebM video.');
      conversion.onProgress = progress => { status.textContent = `Saving section ${i+1} of ${sections.length}: ${Math.round(progress*100)}%…`; };
      await conversion.execute(); output=null;
      const desired=extractFilename(name, section, i);
      const outputName=await uniqueName(folder,desired), handle=await folder.getFileHandle(outputName,{create:true}), writer=await handle.createWritable();
      try { await writer.write(new Blob([target.buffer],{type:'video/webm'})); await writer.close(); }
      catch (error) { try { await writer.abort(); } catch {} try { await folder.removeEntry(outputName); } catch {} throw error; }
      saved.push(outputName); const item=document.createElement('li'); item.textContent=outputName; results.append(item);
    }
    status.textContent = `Saved ${saved.length} section${saved.length===1?'':'s'} in ${folder.name}. The original video was kept.`;
  } catch (error) {
    if (output?.state === 'started') try { await output.cancel(); } catch {}
    status.textContent = `Could not finish extracting: ${error.message}${saved.length ? ` ${saved.length} section(s) were already saved.` : ''}`;
  } finally {
    input?.dispose(); extracting=false; controls.forEach(control => control.disabled=false);
    $('#extractStart').disabled=!$('#extractFile').value || !extractAnalysis; $('#extractFile').disabled=$('#extractFile').options.length<=1;
  }
};
