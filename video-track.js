// Align consecutive frames at reduced resolution, then render at source resolution.
let videoTrackListVersion = 0, videoTrackUrl = null, videoAverageUrl = null, videoTrackBlob = null, videoTrackName = null, videoTrackFrameBounds = null, videoTrackHeatmapUrl = null;
async function refreshVideoTrackFiles() {
  const version = ++videoTrackListVersion, folder = dir, select = $('#videoTrackFile'), previous = select.value;
  select.replaceChildren(new Option(folder ? 'Loading videos…' : 'Connect a folder to see videos', ''));
  select.disabled = true; $('#runVideoTrack').disabled = true;
  if (!folder) return;
  try {
    const entries = [];
    for await (const entry of folder.values()) if (entry.kind === 'file' && /\.(webm|mp4|mov|mkv|ogv)$/i.test(entry.name)) entries.push(entry);
    const videos = await Promise.all(entries.map(async entry => ({name: entry.name, modified: (await entry.getFile()).lastModified})));
    if (version !== videoTrackListVersion || folder !== dir) return;
    videos.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
    select.replaceChildren(new Option(videos.length ? 'Select a video' : 'No videos in this folder', ''));
    for (const video of videos) select.add(new Option(video.name, video.name));
    if (videos.some(video => video.name === previous)) select.value = previous;
    select.disabled = !videos.length; $('#runVideoTrack').disabled = !select.value;
    $('#videoTrackStatus').textContent = select.value ? 'Ready to process.' : videos.length ? 'Select a video to get started.' : 'No videos in the connected folder.';
  } catch (error) {
    if (version !== videoTrackListVersion) return;
    select.replaceChildren(new Option('Could not read folder', ''));
    $('#videoTrackStatus').textContent = 'Could not read the folder: ' + error.message;
  }
}
$('#refreshVideoTrackFiles').onclick = refreshVideoTrackFiles;
function clearVideoTrackResult() {
  if (videoTrackUrl) URL.revokeObjectURL(videoTrackUrl);
  if (videoAverageUrl) URL.revokeObjectURL(videoAverageUrl);
  if (videoTrackHeatmapUrl) URL.revokeObjectURL(videoTrackHeatmapUrl);
  videoTrackHeatmapUrl=null;$('#videoTrackHeatmapVideo').removeAttribute('src');$('#videoTrackHeatmapVideo').style.display='none';$('#videoTrackHeatmap').style.display='block';$('#videoTrackHeatmapZoomControls').hidden=false;
  videoTrackUrl = videoAverageUrl = videoTrackBlob = videoTrackName = videoTrackFrameBounds = null;
  $('#videoTrackPreview').removeAttribute('src'); $('#videoTrackPreview').style.display = 'none';
  $('#videoAverageSection').hidden = true; $('#videoTrackLiveSection').hidden = true; $('#videoTrackUncertain').hidden = true; $('#videoTrackUncertainList').textContent = '';
  $('#downloadVideoTrack').disabled = $('#saveVideoTrack').disabled = $('#downloadVideoAverage').disabled = true;
}
$('#videoTrackFile').onchange = () => { clearVideoTrackResult(); $('#runVideoTrack').disabled = !$('#videoTrackFile').value; $('#videoTrackStatus').textContent = $('#videoTrackFile').value ? 'Ready to process.' : 'Select a video to get started.'; };
const videoTrackYield = () => new Promise(resolve => setTimeout(resolve, 0));
function videoTrackGray(canvas, width, height) {
  const c = document.createElement('canvas'); c.width = width; c.height = height;
  const ctx = c.getContext('2d', {willReadFrequently:true}); ctx.drawImage(canvas, 0, 0, width, height);
  const data = ctx.getImageData(0, 0, width, height).data, result = new Uint8Array(width * height);
  for (let i = 0; i < result.length; i++) result[i] = Math.round(.299 * data[i*4] + .587 * data[i*4+1] + .114 * data[i*4+2]);
  return result;
}
// Find narrow peaks in the number of strong vertical pixel differences at source resolution.
function videoTrackSeams(canvas, percentage) {
  const w=canvas.width, h=canvas.height, data=canvas.getContext('2d',{willReadFrequently:true}).getImageData(0,0,w,h).data;
  const counts=new Uint32Array(h);
  for(let y=2;y<h-1;y++) for(let x=0;x<w;x++) {
    const i=(y*w+x)*4, j=i-w*4;
    const brightness=k=>.299*data[k]+.587*data[k+1]+.114*data[k+2];
    const a=brightness(j-w*4), b=brightness(j), c=brightness(i), d=brightness(i+w*4);
    const diff=Math.abs(c-b);
    if(diff>=30 && diff>1.5*Math.abs(b-a) && diff>1.5*Math.abs(d-c)) counts[y]++;
  }
  return videoTrackSeamsFromCounts(counts,w,h,percentage);
}
// Follow ignored detections across consecutive frames, allowing small row jitter.
function videoTrackPersistIgnoredRows(rows,candidates) {
  return rows.flatMap(row=>{
    const nearest=candidates.reduce((best,c)=>Math.abs(c.row-row)<=4 && (!best || Math.abs(c.row-row)<Math.abs(best.row-row)) ? c : best,null);
    return nearest ? [nearest.row] : [];
  });
}
function videoTrackSeamsFromCounts(counts,w,h,percentage) {
  const candidates=[];
  for(let y=2;y<h-1;y++) {
    if(counts[y]<w*percentage/100 || counts[y]<=counts[y-1] || counts[y]<counts[y+1]) continue;
    const nearby=(counts[y-2]+counts[y-1]+counts[y+1]+(counts[y+2]||0))/4;
    if(counts[y]<nearby*1.5+2) continue;
    candidates.push(y);
  }
  // Collapse peaks within four rows, retaining the strongest one.
  const seams=[];
  for(const y of candidates) {
    if(seams.length && y-seams[seams.length-1]<=4) { if(counts[y]>counts[seams[seams.length-1]]) seams[seams.length-1]=y; }
    else seams.push(y);
  }
  return seams.map(y=>({row:y, count:counts[y], percentage:100*counts[y]/w}));
}
// Parallel row counting on the GPU; peak selection remains shared with the CPU.
async function createVideoTrackGpuSeams() {
  if(!navigator.gpu) throw new Error('WebGPU unavailable');
  const adapter=await navigator.gpu.requestAdapter(); if(!adapter) throw new Error('No WebGPU adapter');
  const device=await adapter.requestDevice();
  const module=device.createShaderModule({code:`
    struct Params { width:u32, height:u32 };
    @group(0) @binding(0) var<storage,read> pixels:array<u32>;
    @group(0) @binding(1) var<storage,read_write> counts:array<u32>;
    @group(0) @binding(2) var<uniform> params:Params;
    fn brightness(p:u32)->f32 {return 0.299*f32(p & 255u)+0.587*f32((p >> 8u) & 255u)+0.114*f32((p >> 16u) & 255u);}
    @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
      let y=id.x; if(y>=params.height){return;} if(y<2u || y+1u>=params.height){counts[y]=0u;return;}
      var count=0u; for(var x=0u;x<params.width;x++){let i=y*params.width+x;let a=brightness(pixels[i-2u*params.width]);let b=brightness(pixels[i-params.width]);let c=brightness(pixels[i]);let d=brightness(pixels[i+params.width]);let diff=abs(c-b);if(diff>=30.0 && diff>1.5*abs(b-a) && diff>1.5*abs(d-c)){count++;}} counts[y]=count;
    }`});
  const info=await module.getCompilationInfo(), errors=info.messages.filter(m=>m.type==='error'); if(errors.length) throw new Error(errors.map(m=>m.message).join('; '));
  const pipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'main'}});
  let input,output,readback,params,group,width=0,height=0;
  function destroyBuffers(){input?.destroy();output?.destroy();readback?.destroy();params?.destroy();}
  return {async detect(canvas,percentage){
    const w=canvas.width,h=canvas.height;
    if(w!==width||h!==height){destroyBuffers();width=w;height=h;
      input=device.createBuffer({size:w*h*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
      output=device.createBuffer({size:h*4,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
      readback=device.createBuffer({size:h*4,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
      params=device.createBuffer({size:16,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST});
      device.queue.writeBuffer(params,0,new Uint32Array([w,h,0,0]));
      group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:input}},{binding:1,resource:{buffer:output}},{binding:2,resource:{buffer:params}}]});
    }
    const pixels=canvas.getContext('2d',{willReadFrequently:true}).getImageData(0,0,w,h).data;device.queue.writeBuffer(input,0,pixels);
    const encoder=device.createCommandEncoder(),pass=encoder.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(Math.ceil(h/64));pass.end();encoder.copyBufferToBuffer(output,0,readback,0,h*4);device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);const counts=new Uint32Array(readback.getMappedRange().slice(0));readback.unmap();return videoTrackSeamsFromCounts(counts,w,h,percentage);
  },destroy(){destroyBuffers();device.destroy();}};
}
// Score the independent local translation candidates in parallel on WebGPU.
async function createVideoTrackGpuAlignment() {
  if(!navigator.gpu) throw new Error('WebGPU unavailable');
  const adapter=await navigator.gpu.requestAdapter(); if(!adapter) throw new Error('No WebGPU adapter');
  const device=await adapter.requestDevice();
  const module=device.createShaderModule({code:`
    struct Params { width:u32, height:u32, n:u32, count:u32, cx:i32, cy:i32, radius:i32, scale:f32 };
    @group(0) @binding(0) var<storage,read> image:array<u32>;
    @group(0) @binding(1) var<storage,read> points:array<u32>;
    @group(0) @binding(2) var<storage,read_write> scores:array<f32>;
    @group(0) @binding(3) var<uniform> p:Params;
    fn diff(a:u32,b:u32)->f32 {return f32(max(a,b)-min(a,b));}
    @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
      let c=id.x; if(c>=p.count){return;} let side=u32(p.radius*2+1);
      let dx=p.cx-p.radius+i32(c%side); let dy=p.cy-p.radius+i32(c/side);
      var total=0.0; var weight=0.0; var count=0u;
      for(var k=0u;k<p.n;k++){let o=k*8u;let x=i32(floor(f32(dx)+p.scale*f32(points[o])+0.5));let y=i32(floor(f32(dy)+p.scale*f32(points[o+1u])+0.5));
        if(x<2||x>=i32(p.width)-2||y<2||y>=i32(p.height)-2){continue;} let i=u32(y)*p.width+u32(x);
        let d=diff(points[o+2u],image[i])+diff(points[o+4u],image[i-2u])+diff(points[o+5u],image[i+2u])+diff(points[o+6u],image[i-2u*p.width])+diff(points[o+7u],image[i+2u*p.width]);
        let wt=f32(min(32u,max(1u,points[o+3u])));total+=min(60.0,d/5.0)*wt;weight+=wt;count++;
      }
      if(count<max(12u,(p.n+1u)/2u)){scores[c]=1e30;}else{scores[c]=total/weight+20.0*(1.0-f32(count)/f32(p.n));}
    }`});
  const info=await module.getCompilationInfo(),errors=info.messages.filter(m=>m.type==='error');if(errors.length)throw new Error(errors.map(m=>m.message).join('; '));
  const pipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'main'}});
  return {async score(reference,points,w,h,predicted,radius){
    const side=2*radius+1,count=side*side, packed=new Uint32Array(points.length*8);
    points.forEach((p,i)=>packed.set([p.x,p.y,p.value,p.strength,...p.patch],i*8));
    const args=new ArrayBuffer(32),u=new Uint32Array(args),i=new Int32Array(args),f=new Float32Array(args);u[0]=w;u[1]=h;u[2]=points.length;u[3]=count;i[4]=Math.round(predicted.dx);i[5]=Math.round(predicted.dy);i[6]=radius;f[7]=predicted.scale;
    const buffers=[];const make=(size,usage)=>{const b=device.createBuffer({size,usage});buffers.push(b);return b;};
    try {
      const img=make(reference.length*4,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST),features=make(packed.byteLength,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST),out=make(count*4,GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC),read=make(count*4,GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ),params=make(32,GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST);
      device.queue.writeBuffer(img,0,new Uint32Array(reference));device.queue.writeBuffer(features,0,packed);device.queue.writeBuffer(params,0,args);
      const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:img}},{binding:1,resource:{buffer:features}},{binding:2,resource:{buffer:out}},{binding:3,resource:{buffer:params}}]});
      const enc=device.createCommandEncoder(),pass=enc.beginComputePass();pass.setPipeline(pipeline);pass.setBindGroup(0,group);pass.dispatchWorkgroups(Math.ceil(count/64));pass.end();enc.copyBufferToBuffer(out,0,read,0,count*4);device.queue.submit([enc.finish()]);await read.mapAsync(GPUMapMode.READ);const result=new Float32Array(read.getMappedRange().slice(0));read.unmap();return result;
    } finally {buffers.forEach(b=>b.destroy());}
  },destroy(){device.destroy();}};
}
// Sample high-contrast points throughout the frame, so blank areas do not dominate.
function videoTrackFeatures(image,w,h,contrast=8) {
  const points=[];
  for(let ty=2;ty<h-2;ty+=24) for(let tx=2;tx<w-2;tx+=24) {
    const candidates=[];
    for(let y=ty;y<Math.min(ty+24,h-2);y+=2) for(let x=tx;x<Math.min(tx+24,w-2);x+=2) {
      const i=y*w+x, strength=Math.abs(image[i+1]-image[i-1])+Math.abs(image[i+w]-image[i-w]);
      if(strength>=contrast) candidates.push({x,y,value:image[i],strength,patch:[image[i-2],image[i+2],image[i-2*w],image[i+2*w]]});
    }
    candidates.sort((a,b)=>b.strength-a.strength);
    points.push(...candidates.slice(0,4));
  }
  return points;
}
// Compare pixels near selected features; capped differences reduce moving-object influence.
function videoTrackPixelScore(reference,current,points,w,h,dx,dy,scale) {
  const seen=new Set(); let sum=0,overlap=0,detail=0;
  for(const p of points) for(let oy=-2;oy<=2;oy++) for(let ox=-2;ox<=2;ox++) {
    const x=p.x+ox,y=p.y+oy;
    if(x<0||x>=w||y<0||y>=h)continue;
    const key=y*w+x;if(seen.has(key))continue;seen.add(key);
    const rx=Math.round(dx+scale*x),ry=Math.round(dy+scale*y);
    if(rx<1||rx>=w-1||ry<1||ry>=h-1)continue;
    const i=ry*w+rx;
    if(Math.abs(reference[i+1]-reference[i-1])+Math.abs(reference[i+w]-reference[i-w])>=8)detail++;
    sum+=Math.min(40,Math.abs(current[key]-reference[i]));overlap++;
  }
  if(overlap<12 || overlap<seen.size*.5 || detail<Math.max(4,overlap*.05))return Infinity;
  return sum/overlap+20*(1-overlap/seen.size);
}
// Current (x,y) maps to reference (dx + scale*x, dy + scale*y).
function videoTrackFeatureScore(reference,points,w,h,dx,dy,scale=1) {
  let total=0,count=0,detailCount=0,weightTotal=0; const regions=new Float64Array(8),regionCounts=new Uint16Array(8);
  for(const p of points) {
    const x=Math.round(dx+scale*p.x),y=Math.round(dy+scale*p.y);
    if(x<2||x>=w-2||y<2||y>=h-2)continue;
    const i=y*w+x, offsets=[-2,2,-2*w,2*w];
    if(Math.abs(reference[i+1]-reference[i-1])+Math.abs(reference[i+w]-reference[i-w])>=8) detailCount++;
    let diff=Math.abs(p.value-reference[i]);
    // Compare a small neighbourhood, not only the brightness of an edge pixel.
    for(let k=0;k<4;k++) diff+=Math.abs(p.patch[k]-reference[i+offsets[k]]);
    diff=Math.min(60,diff/5);
    // Strong features carry more evidence than low-contrast background noise.
    const weight=Math.min(32,Math.max(1,p.strength));
    const region=Math.min(3,Math.floor(p.x*4/w))+4*Math.min(1,Math.floor(p.y*2/h));
    total+=diff*weight;weightTotal+=weight;count++;regions[region]+=diff;regionCounts[region]++;
  }
  if(count<Math.max(12,points.length*.5))return {score:Infinity,regions,regionCounts,detailCount,count};
  return {score:total/weightTotal+20*(1-count/points.length),regions,regionCounts,detailCount,count};
}
// A distinct local minimum must have evidence on all sides and no comparable
// distant minimum. Scores here all come from the same feature-score search.
function videoTrackDistinctPeak(scores, best, scale) {
  const key=(x,y)=>`${x},${y}`;
  const center=scores.get(key(best.dx,best.dy));
  if(!center || center.scale!==scale || !Number.isFinite(center.score))return false;
  const margin=Math.max(.7,center.score*.08);
  for(const [dx,dy] of [[-3,0],[3,0],[0,-3],[0,3],[-3,-3],[-3,3],[3,-3],[3,3]]) {
    const neighbor=scores.get(key(best.dx+dx,best.dy+dy));
    if(!neighbor || neighbor.scale!==scale || !Number.isFinite(neighbor.score) || neighbor.score<center.score+margin)return false;
  }
  let distant=0;
  for(const candidate of scores.values()) {
    if(candidate.scale!==scale || !Number.isFinite(candidate.score) || Math.hypot(candidate.dx-best.dx,candidate.dy-best.dy)<6)continue;
    distant++;
    if(candidate.score<center.score+margin)return false;
  }
  return distant>=8;
}
function videoTrackMatch(reference,current,w,h,predicted={dx:0,dy:0,scale:1},threshold=10,settings={}) {
  const points=videoTrackFeatures(current,w,h,settings.contrast ?? 8).filter(p => !settings.rowRange || (p.y >= settings.rowRange[0]+2 && p.y < settings.rowRange[1]-2));
  if(points.length<12)return {dx:predicted.dx,dy:predicted.dy,scale:predicted.scale,uncertain:true,score:Infinity,reason:'too few features'};
  let best={dx:Math.round(predicted.dx),dy:Math.round(predicted.dy),scale:predicted.scale,score:Infinity};
  const radius=Math.max(10,Math.round(Math.min(w,h)*(settings.radius ?? .05))), cx=Math.round(predicted.dx),cy=Math.round(predicted.dy);
  const anchor=settings.searchAnchor ?? predicted, maxDistance=settings.maxDistance ?? Infinity;
  const withinLimit=(dx,dy)=>Math.hypot((dx-anchor.dx)*(settings.sourcePixelX ?? 1),(dy-anchor.dy)*(settings.sourcePixelY ?? 1))<=maxDistance+1e-9;
  const promising=new Map(), localScores=new Map();
  const scoreAt=(dx,dy,scale,phase)=>{
    const index=(dy-cy+radius)*(radius*2+1)+(dx-cx+radius);
    const cached=phase==='local' && settings.gpuScores && scale===predicted.scale ? settings.gpuScores[index] : undefined;
    const result=cached===undefined ? videoTrackFeatureScore(reference,points,w,h,dx,dy,scale) : {score:cached>=1e29?Infinity:cached};
    settings.trace?.push({dx,dy,scale,score:result.score,phase});
    if(phase==='local')localScores.set(`${dx},${dy}`,{dx,dy,scale,score:result.score});
    if(settings.pixelRefine && phase!=='rival check' && Number.isFinite(result.score)) {
      const key=`${Math.floor(dx/4)},${Math.floor(dy/4)},${scale}`, adjusted=result.score+Math.hypot(dx-cx,dy-cy)*.01;
      if(!promising.has(key) || adjusted<promising.get(key).score) promising.set(key,{dx,dy,scale,score:adjusted});
    }
    return result;
  };
  function search(scale,range,step) {
    for(let dy=cy-range;dy<=cy+range;dy+=step)for(let dx=cx-range;dx<=cx+range;dx+=step){
      if(!withinLimit(dx,dy)) continue;
      const result=scoreAt(dx,dy,scale,'local');
      // Penalize scale changes and large jumps slightly when several matches are similar.
      const adjusted=result.score+Math.hypot(dx-predicted.dx,dy-predicted.dy)*.01;
      if(adjusted<best.score)best={dx,dy,scale,score:adjusted,raw:result};
    }
  }
  search(predicted.scale,radius,1);
  if(best.raw && !best.raw.regions) best.raw=videoTrackFeatureScore(reference,points,w,h,best.dx,best.dy,best.scale);
  // If the local match is weak, search farther along both axes for a fast move.
  if(best.score>10) {
    const rangeX=Math.round(w*.4),rangeY=Math.round(h*.4);
    for(let dy=-rangeY;dy<=rangeY;dy++)for(let dx=cx-2;dx<=cx+2;dx++){
      if(!withinLimit(dx,dy)) continue;
      const raw=scoreAt(dx,dy,predicted.scale,'wider search');
      if(raw.score+Math.hypot(dx-cx,dy-cy)*.01<best.score)best={dx,dy,scale:predicted.scale,score:raw.score+Math.hypot(dx-cx,dy-cy)*.01,raw};
    }
    for(let dx=-rangeX;dx<=rangeX;dx++)for(let dy=cy-2;dy<=cy+2;dy++){
      if(!withinLimit(dx,dy)) continue;
      const raw=scoreAt(dx,dy,predicted.scale,'wider search');
      if(raw.score+Math.hypot(dx-cx,dy-cy)*.01<best.score)best={dx,dy,scale:predicted.scale,score:raw.score+Math.hypot(dx-cx,dy-cy)*.01,raw};
    }
  }
  // Test zoom only at the best translation; it must win clearly across independent regions.
  const translation={...best}, alternatives=[];
  for(const factor of (settings.zoom === false ? [] : [.94,.97,1.03,1.06])) {
    const scale=predicted.scale*factor;
    for(let dy=translation.dy-2;dy<=translation.dy+2;dy++)for(let dx=translation.dx-2;dx<=translation.dx+2;dx++){
      if(!withinLimit(dx,dy)) continue;
      const raw=scoreAt(dx,dy,scale,'scale');
      alternatives.push({dx,dy,scale,score:raw.score,raw});
    }
  }
  alternatives.sort((a,b)=>a.score-b.score);
  const zoom=alternatives[0];
  if(zoom && translation.raw && zoom.score+1<translation.raw.score*.8){
    let improved=0,eligible=0;
    for(let i=0;i<8;i++)if(translation.raw.regionCounts[i]>=3&&zoom.raw.regionCounts[i]>=3){eligible++;if(zoom.raw.regions[i]/zoom.raw.regionCounts[i]+1<translation.raw.regions[i]/translation.raw.regionCounts[i]*.85)improved++;}
    if(eligible>=3&&improved>=Math.max(3,Math.ceil(eligible*.6)))best=zoom;
  }
  // Refine a small set of spatially distinct feature candidates with pixel comparisons.
  let refinedRival=Infinity;
  if(settings.pixelRefine && Number.isFinite(best.score)) {
    const candidates=[{dx:best.dx,dy:best.dy,scale:best.scale,score:best.score},...promising.values()]
      .sort((a,b)=>a.score-b.score);
    const chosen=[];
    for(const candidate of candidates) {
      if(candidate.scale!==best.scale)continue;
      if(chosen.some(p=>p.scale===candidate.scale && Math.hypot(p.dx-candidate.dx,p.dy-candidate.dy)<3))continue;
      chosen.push(candidate);if(chosen.length===12)break;
    }
    const refined=chosen.map(candidate=>{
      const raw=videoTrackFeatureScore(reference,points,w,h,candidate.dx,candidate.dy,candidate.scale);
      const pixel=videoTrackPixelScore(reference,current,points,w,h,candidate.dx,candidate.dy,candidate.scale);
      const score=(raw.score+pixel)/2+Math.hypot(candidate.dx-cx,candidate.dy-cy)*.01;
      settings.trace?.push({...candidate,score,phase:'pixel refinement'});
      return {...candidate,score,raw};
    }).filter(candidate=>Number.isFinite(candidate.score)).sort((a,b)=>a.score-b.score);
    if(refined.length) {
      best=refined[0];
      const other=refined.find(p=>Math.hypot(p.dx-best.dx,p.dy-best.dy)>=3);
      if(other)refinedRival=other.score;
    } else best={...best,score:Infinity};
  }
  // A similarly good distant match or a high residual means the estimate is ambiguous.
  let rival=Infinity;
  for(let dy=cy-radius;dy<=cy+radius;dy+=2)for(let dx=cx-radius;dx<=cx+radius;dx+=2){
    if(!withinLimit(dx,dy) || Math.hypot(dx-best.dx,dy-best.dy)<3)continue;
    rival=Math.min(rival,scoreAt(dx,dy,best.scale,'rival check').score);
  }
  // A well-isolated peak can tolerate a higher residual, but an exceptionally
  // poor score still needs review. Other matches retain the usual cutoff.
  const distinctPeak=videoTrackDistinctPeak(localScores,best,best.scale);
  const poorScoreLimit=distinctPeak ? Math.max(40,threshold*3+10) : threshold*2+4;
  let reason=null;
  if(!Number.isFinite(best.score)) reason='insufficient overlap';
  else if(best.raw && best.raw.detailCount < Math.max(12,best.raw.count*.25)) reason='too little overlapping reference detail';
  else if(best.score>poorScoreLimit) reason=`poor match (score ${best.score.toFixed(1)})`;
  else if((settings.pixelRefine ? refinedRival : rival)<best.score+Math.max(.7,best.score*.08) && !distinctPeak) reason='multiple similar matches';
  else if(Number.isFinite(maxDistance) && Math.hypot((best.dx-anchor.dx)*(settings.sourcePixelX ?? 1),(best.dy-anchor.dy)*(settings.sourcePixelY ?? 1)) >= maxDistance-Math.max(settings.sourcePixelX ?? 1,settings.sourcePixelY ?? 1)) reason='search limit reached; increase maximum search distance';
  return {...best,uncertain:reason!==null,reason,featureCount:points.length};
}
// Match a small row block along the direction established by the largest block.
// Horizontal samples remain inside even a one-analysis-row block; no pixels across
// a discontinuity are used as evidence.
function videoTrackDirectionalMatch(reference,current,w,h,anchor,largest,rowRange,threshold,settings={}) {
  const scale=largest.scale, fallback={dx:largest.dx,dy:largest.dy,scale,uncertain:true,score:Infinity};
  const dx=largest.dx-anchor.dx,dy=largest.dy-anchor.dy,length=Math.hypot(dx,dy);
  if(length<1e-6) {
    // Without a direction, use the same two-dimensional search as the largest block.
    return videoTrackMatch(reference,current,w,h,{...anchor,scale},threshold,{...settings,rowRange,zoom:false,gpuScores:undefined});
  }
  const points=[], top=Math.max(0,Math.floor(rowRange[0])),bottom=Math.min(h,Math.ceil(rowRange[1]));
  for(let tx=2;tx<w-2;tx+=24){
    const candidates=[];
    for(let y=top;y<bottom;y++) for(let x=tx;x<Math.min(tx+24,w-2);x++){
      const i=y*w+x,strength=Math.abs(current[i+1]-current[i-1]);
      if(strength>=(settings.contrast ?? 8)) candidates.push({x,y,strength,values:[current[i-2],current[i],current[i+2]]});
    }
    candidates.sort((a,b)=>b.strength-a.strength);points.push(...candidates.slice(0,4));
  }
  if(points.length<4)return {...fallback,reason:'too few features in row block',featureCount:points.length};
  const ux=dx/length,uy=dy/length, px=settings.sourcePixelX ?? 1,py=settings.sourcePixelY ?? 1;
  const maxDistance=settings.maxDistance ?? Math.hypot(w*px,h*py), stepSize=Math.hypot(ux*px,uy*py);
  const candidates=[],visited=new Set();
  for(let t=0;t<=maxDistance/stepSize+1;t++){
    const x=Math.round(anchor.dx+ux*t),y=Math.round(anchor.dy+uy*t),key=x+','+y;
    if(visited.has(key) || Math.hypot((x-anchor.dx)*px,(y-anchor.dy)*py)>maxDistance+1e-9)continue;
    visited.add(key);let sum=0,weight=0,count=0,detailCount=0;
    for(const p of points){
      const rx=Math.round(x+scale*p.x),ry=Math.round(y+scale*p.y);
      if(rx<2||rx>=w-2||ry<0||ry>=h)continue;
      const i=ry*w+rx, diff=Math.min(60,(Math.abs(p.values[0]-reference[i-2])+Math.abs(p.values[1]-reference[i])+Math.abs(p.values[2]-reference[i+2]))/3), wt=Math.min(32,Math.max(1,p.strength));
      if(Math.abs(reference[i+1]-reference[i-1])>=8) detailCount++;
      sum+=diff*wt;weight+=wt;count++;
    }
    const score=count>=Math.max(4,points.length*.5)?sum/weight+20*(1-count/points.length):Infinity;
    const candidate={dx:x,dy:y,scale,score,detailCount,count,phase:'directional search'};candidates.push(candidate);settings.trace?.push(candidate);
  }
  const ordered=candidates.filter(p=>Number.isFinite(p.score)).sort((a,b)=>a.score-b.score);
  if(!ordered.length)return {...fallback,reason:'insufficient overlap in row block',featureCount:points.length};
  const best=ordered[0],rival=ordered.find(p=>Math.hypot(p.dx-best.dx,p.dy-best.dy)>=3);
  let reason=null;
  if(best.detailCount < Math.max(4,best.count*.25)) reason='too little overlapping reference detail in row block';
  else if(best.score>threshold*2+4) reason=`poor block match (score ${best.score.toFixed(1)})`;
  else if(rival && rival.score<best.score+Math.max(.7,best.score*.08)) reason='multiple similar block matches';
  return {...best,uncertain:reason!==null,reason,featureCount:points.length};
}
// Move the live canvas into a modal so the same updating canvas is shown at either size.
const videoTrackLiveDialog=$('#videoTrackLiveDialog'), videoTrackLiveCanvas=$('#videoTrackLive');
$('#videoTrackLiveExpand').onclick=()=>{
  $('#videoTrackLiveDialogContainer').append(videoTrackLiveCanvas);
  videoTrackLiveCanvas.style.width='min(100%, calc((94vh - 90px) * 1.6))';videoTrackLiveCanvas.style.maxWidth='100%';videoTrackLiveCanvas.style.maxHeight='calc(94vh - 90px)';
  videoTrackLiveDialog.showModal();
};
$('#videoTrackLiveClose').onclick=()=>videoTrackLiveDialog.close();
videoTrackLiveDialog.onclose=()=>{
  $('#videoTrackLiveContainer').append(videoTrackLiveCanvas);
  videoTrackLiveCanvas.style.width='100%';videoTrackLiveCanvas.style.maxWidth='';videoTrackLiveCanvas.style.maxHeight='';
};
// Draw the search scores using the same colour scale as the review map.
function videoTrackDrawLiveHeatmap(canvas, trace, match, sx, sy, gridScale) {
  const ctx=canvas.getContext('2d');ctx.fillStyle='#102f3b';ctx.fillRect(0,0,canvas.width,canvas.height);
  const points=trace.filter(p=>p.phase==='local' || p.phase==='wider search');
  if(!points.length){ctx.fillStyle='#fff';ctx.font='16px sans-serif';ctx.fillText('No match search for this frame',20,35);return;}
  let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity,minScore=Infinity,maxScore=-Infinity;
  for(const p of points){minX=Math.min(minX,p.dx*sx);maxX=Math.max(maxX,p.dx*sx);minY=Math.min(minY,p.dy*sy);maxY=Math.max(maxY,p.dy*sy);if(Number.isFinite(p.score)){minScore=Math.min(minScore,p.score);maxScore=Math.max(maxScore,p.score);}}
  if(!Number.isFinite(minScore)){minScore=0;maxScore=1;}
  const scale=gridScale,cx=(minX+maxX)/2,cy=(minY+maxY)/2;
  const pos=p=>({x:canvas.width/2+(p.dx*sx-cx)*scale,y:canvas.height/2+(p.dy*sy-cy)*scale});
  for(const p of points){const point=pos(p),t=Math.max(0,Math.min(1,(p.score-minScore)/Math.max(1,maxScore-minScore)));ctx.fillStyle=Number.isFinite(p.score)?`hsl(${120*(1-t)},85%,55%)`:'#8a9499';const w=sx*scale,h=sy*scale,left=Math.floor(point.x-w/2),top=Math.floor(point.y-h/2);ctx.fillRect(left,top,Math.ceil(point.x+w/2)-left,Math.ceil(point.y+h/2)-top);}
  if(match && Number.isFinite(match.score)){const point=pos(match);ctx.strokeStyle='#36e9ed';ctx.lineWidth=2;ctx.beginPath();ctx.arc(point.x,point.y,8,0,Math.PI*2);ctx.stroke();}
}
// Show every evaluated candidate for the uncertain frame without changing tracking decisions.
function videoTrackReviewFrame({frame,frameNumber,current,reference,matches,width,height,sourceWidth,sourceHeight,reasons,seamCandidates=[],canDontSplit=false,setCancel,cancel}) {
  const dialog=$('#videoTrackReview'), overlay=$('#videoTrackReviewOverlay'), map=$('#videoTrackReviewMap');
  const matchSelect=$('#videoTrackReviewMatch'), info=$('#videoTrackReviewPositionInfo');
  $('#videoTrackReviewTitle').textContent=`Frame ${frameNumber}`;
  $('#videoTrackReviewReason').textContent=reasons.length ? reasons.join('; ') : (reference ? 'Match is not uncertain.' : 'Starting reference frame — no previous frame is available for matching.');
  $('#videoTrackReviewCandidates').textContent=seamCandidates.length ? 'Candidate lines: '+seamCandidates.map(c=>`row ${c.row} (${c.percentage.toFixed(1)}% of pixels; threshold ${c.threshold}%) — ${c.status}`).join('; ') : 'No candidate discontinuity lines.';
  $('#videoTrackReviewSearch').hidden=!matches.length;
  overlay.width=width;overlay.height=height;
  function grayCanvas(pixels) {
    if(!pixels) return null;
    const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
    const context=canvas.getContext('2d'),image=context.createImageData(width,height);
    for(let i=0;i<pixels.length;i++){image.data[i*4]=image.data[i*4+1]=image.data[i*4+2]=pixels[i];image.data[i*4+3]=255;}
    context.putImageData(image,0,0);return canvas;
  }
  const refCanvas=grayCanvas(reference),currentCanvas=grayCanvas(current), sx=sourceWidth/width,sy=sourceHeight/height;
  matchSelect.replaceChildren();
  for(let i=0;i<matches.length;i++) matchSelect.add(new Option(`${matches[i].name}${matches[i].match.uncertain ? ' — uncertain' : ''}`,String(i)));
  if(!matches.length) matchSelect.add(new Option('No match was searched for this frame',''));
  let selected=0, dots=[], currentReview=null, zoom=1, panX=0, panY=0, drag=null, mapGeometry=null;
  function imageZoom(canvas,prefix,paint) {
    let factor=1,offsetX=0,offsetY=0,dragStart=null;
    const point=event=>{const r=canvas.getBoundingClientRect();return {x:(event.clientX-r.left)*canvas.width/r.width,y:(event.clientY-r.top)*canvas.height/r.height};};
    function render(){
      const c=canvas.getContext('2d');c.setTransform(1,0,0,1,0,0);c.clearRect(0,0,canvas.width,canvas.height);
      c.save();c.setTransform(factor,0,0,factor,offsetX,offsetY);paint(c);c.restore();
      $(`#${prefix}ZoomLevel`).textContent=`${Math.round(factor*100)}%`;
      $(`#${prefix}ZoomOut`).disabled=factor<=1;$(`#${prefix}ZoomIn`).disabled=factor>=32;
    }
    function change(next,x,y){const value=Math.max(1,Math.min(32,next)),ratio=value/factor;offsetX=x-(x-offsetX)*ratio;offsetY=y-(y-offsetY)*ratio;factor=value;if(factor===1)offsetX=offsetY=0;render();}
    $(`#${prefix}ZoomIn`).onclick=()=>change(factor*1.5,canvas.width/2,canvas.height/2);
    $(`#${prefix}ZoomOut`).onclick=()=>change(factor/1.5,canvas.width/2,canvas.height/2);
    $(`#${prefix}Reset`).onclick=()=>{factor=1;offsetX=offsetY=0;render();};
    canvas.onwheel=event=>{event.preventDefault();const p=point(event);change(factor*(event.deltaY<0?1.5:1/1.5),p.x,p.y);};
    canvas.onpointerdown=event=>{if(event.button!==0)return;dragStart={...point(event),offsetX,offsetY};canvas.setPointerCapture(event.pointerId);canvas.style.cursor='grabbing';};
    canvas.onpointermove=event=>{if(!dragStart)return;const p=point(event);offsetX=dragStart.offsetX+p.x-dragStart.x;offsetY=dragStart.offsetY+p.y-dragStart.y;render();};
    canvas.onpointerup=canvas.onpointercancel=()=>{dragStart=null;canvas.style.cursor='grab';};
    render();return render;
  }
  let renderOverlay=()=>{};
  renderOverlay=imageZoom(overlay,'videoTrackOverlay',o=>{
    if(refCanvas)o.drawImage(refCanvas,0,0);
    const candidate=currentReview?.trace[selected];
    if(candidate && refCanvas){
      o.save();o.globalAlpha=.5;
      if(currentReview.rowRange){const [top,bottom]=currentReview.rowRange;o.beginPath();o.rect(0,candidate.dy+candidate.scale*top,width,Math.max(0,(bottom-top)*candidate.scale));o.clip();}
      o.drawImage(currentCanvas,candidate.dx,candidate.dy,width*candidate.scale,height*candidate.scale);o.restore();
    } else if(!refCanvas) o.drawImage(currentCanvas,0,0);
    if(!$('#videoTrackHideSplits').checked) {o.save();o.lineWidth=Math.max(1,height/400);for(const seam of seamCandidates){o.strokeStyle=seam.status==='confirmed'?'#ff4747':'#ffd34e';o.beginPath();o.moveTo(0,seam.row*height/sourceHeight);o.lineTo(width,seam.row*height/sourceHeight);o.stroke();}o.restore();}
  });
  $('#videoTrackHideSplits').onchange=()=>renderOverlay();
  const scoreText=n=>Number.isFinite(n) ? n.toFixed(2) : 'insufficient overlap';
  function draw() {
    const ctx=map.getContext('2d');ctx.fillStyle='#102f3b';ctx.fillRect(0,0,map.width,map.height);
    const candidate=currentReview?.trace[selected];
    renderOverlay();
    if(!currentReview || !currentReview.trace.length){info.textContent='No candidate positions were evaluated for this match.';return;}
    const trace=currentReview.trace;
    let minX=Infinity,maxX=-Infinity,minY=Infinity,maxY=-Infinity,minScore=Infinity,maxScore=-Infinity;
    for(const p of trace){if(p.phase==='manual position')continue;minX=Math.min(minX,p.dx*sx);maxX=Math.max(maxX,p.dx*sx);minY=Math.min(minY,p.dy*sy);maxY=Math.max(maxY,p.dy*sy);if(Number.isFinite(p.score)){minScore=Math.min(minScore,p.score);maxScore=Math.max(maxScore,p.score);}}
    if(!Number.isFinite(minScore)){minScore=0;maxScore=1;}
    const pad=28, spanX=Math.max(1,maxX-minX),spanY=Math.max(1,maxY-minY), scale=Math.min((map.width-2*pad)/spanX,(map.height-2*pad)/spanY);
    const cx=(minX+maxX)/2,cy=(minY+maxY)/2;
    mapGeometry={cx,cy,scale};
    const screen=(x,y)=>({x:map.width/2+(x*sx-cx)*scale*zoom+panX,y:map.height/2+(y*sy-cy)*scale*zoom+panY});
    dots=trace.map((p,i)=>({...screen(p.dx,p.dy),i}));
    $('#videoTrackMapZoomLevel').textContent=`${Math.round(zoom*100)}%`;
    $('#videoTrackMapZoomOut').disabled=zoom<=1;
    $('#videoTrackMapZoomIn').disabled=zoom>=32;
    for(const dot of dots){const p=trace[dot.i];if(p.phase==='manual position')continue;const t=Math.max(0,Math.min(1,(p.score-minScore)/Math.max(1,maxScore-minScore)));ctx.fillStyle=Number.isFinite(p.score)?`hsl(${120*(1-t)},85%,55%)`:'#8a9499';const cellWidth=sx*scale*zoom,cellHeight=sy*scale*zoom;const left=Math.floor(dot.x-cellWidth/2),top=Math.floor(dot.y-cellHeight/2),right=Math.ceil(dot.x+cellWidth/2),bottom=Math.ceil(dot.y+cellHeight/2);ctx.fillRect(left,top,right-left,bottom-top);}
    const best=currentReview.match;
    if(Number.isFinite(best.score)){ctx.strokeStyle='#36e9ed';ctx.lineWidth=2;ctx.beginPath();const point=screen(best.dx,best.dy);ctx.arc(point.x,point.y,8,0,Math.PI*2);ctx.stroke();}
    if(candidate){const d=dots[selected];ctx.strokeStyle='white';ctx.lineWidth=2;ctx.beginPath();ctx.arc(d.x,d.y,5,0,Math.PI*2);ctx.stroke();info.textContent=`${candidate.phase}: x ${Math.round(candidate.dx*sx)} px, y ${Math.round(candidate.dy*sy)} px; scale ${candidate.scale.toFixed(3)}; ${candidate.phase==='manual position' ? 'not searched or scored' : `score ${scoreText(candidate.score)}`}. Best match: ${scoreText(best.score)}${best.reason ? ` (${best.reason})` : ''}.`;}
  }
  function selectMatch() {
    currentReview=matches[Number(matchSelect.value)] || null;zoom=1;panX=panY=0;
    const trace=currentReview?.trace || [];
    const best=currentReview?.match;
    selected=Math.max(0,trace.findIndex(p=>p.dx===best.dx && p.dy===best.dy && p.scale===best.scale));
    draw();
  }
  matchSelect.onchange=selectMatch;
  const mapPoint=event=>{const rect=map.getBoundingClientRect();return {x:(event.clientX-rect.left)*map.width/rect.width,y:(event.clientY-rect.top)*map.height/rect.height};};
  function changeZoom(next,x,y){
    const newZoom=Math.max(1,Math.min(32,next)),ratio=newZoom/zoom;
    panX=(x-map.width/2)*(1-ratio)+panX*ratio;panY=(y-map.height/2)*(1-ratio)+panY*ratio;
    zoom=newZoom;if(zoom===1){panX=panY=0;}draw();
  }
  function selectedPoint(){return dots[selected] || {x:map.width/2,y:map.height/2};}
  $('#videoTrackMapZoomIn').onclick=()=>{const p=selectedPoint();changeZoom(zoom*1.5,p.x,p.y);};
  $('#videoTrackMapZoomOut').onclick=()=>{const p=selectedPoint();changeZoom(zoom/1.5,p.x,p.y);};
  $('#videoTrackMapReset').onclick=()=>{zoom=1;panX=panY=0;draw();};
  map.onwheel=event=>{event.preventDefault();const p=mapPoint(event);changeZoom(zoom*(event.deltaY<0?1.5:1/1.5),p.x,p.y);};
  function selectMapPosition(event){
    if(!dots.length || !mapGeometry)return;
    const {x,y}=mapPoint(event), {cx,cy,scale}=mapGeometry;
    const dx=Math.round(((x-map.width/2-panX)/(scale*zoom)+cx)/sx),dy=Math.round(((y-map.height/2-panY)/(scale*zoom)+cy)/sy);
    const existing=currentReview.trace.findIndex(p=>p.dx===dx && p.dy===dy && p.phase!=='manual position');
    if(existing>=0) selected=existing;
    else {
      const candidate={dx,dy,scale:currentReview.match.scale,score:Infinity,phase:'manual position'};
      let index=currentReview.trace.findIndex(p=>p.phase==='manual position');
      if(index<0){index=currentReview.trace.length;currentReview.trace.push(candidate);}
      else currentReview.trace[index]=candidate;
      selected=index;
    }
    draw();
  }
  map.oncontextmenu=event=>event.preventDefault();
  map.onpointerdown=event=>{
    if((event.button!==0 && event.button!==2) || drag)return;
    event.preventDefault();drag={...mapPoint(event),panX,panY,button:event.button,pointerId:event.pointerId};
    map.setPointerCapture(event.pointerId);
    if(drag.button===0)selectMapPosition(event);else map.style.cursor='grabbing';
  };
  map.onpointermove=event=>{
    if(!drag || event.pointerId!==drag.pointerId)return;
    if(drag.button===0)selectMapPosition(event);
    else {const p=mapPoint(event);panX=drag.panX+p.x-drag.x;panY=drag.panY+p.y-drag.y;draw();}
  };
  map.onpointerup=map.onpointercancel=event=>{if(drag && event.pointerId===drag.pointerId){drag=null;map.style.cursor='crosshair';}};
  matchSelect.value=String(Math.max(0,matches.findIndex(item=>item.match.uncertain)));selectMatch();
  return new Promise(resolve=>{
    let done=false;
    const nextButton=$('#videoTrackReviewNext'), continueButton=$('#videoTrackReviewContinue'), dontSplitButton=$('#videoTrackReviewDontSplit');
    dontSplitButton.disabled=!canDontSplit;
    nextButton.disabled=false; continueButton.disabled=false;
    const finish=action=>{
      if(done)return;done=true;
      if(action==='cancel')cancel();
      if(action==='next') {
        nextButton.disabled=true; continueButton.disabled=true;
        $('#videoTrackReviewReason').textContent='Processing next frame…';
        setCancel(()=>{cancel();if(dialog.open)dialog.close();});
      } else {if(dialog.open)dialog.close();setCancel(null);}
      resolve(action);
    };
    setCancel(()=>finish('cancel'));
    dontSplitButton.onclick=()=>finish('dont-split');
    nextButton.onclick=()=>finish('next');
    continueButton.onclick=()=>finish('continue');
    $('#videoTrackReviewCancel').onclick=()=>{if(done){cancel();if(dialog.open)dialog.close();}else finish('cancel');};
    dialog.onkeydown=event=>{
      if(event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)return;
      if(event.key==='ArrowRight' && !nextButton.disabled){event.preventDefault();finish('next');}
      else if(event.key==='Enter' && !continueButton.disabled){event.preventDefault();finish('continue');}
    };
    dialog.oncancel=event=>{event.preventDefault();if(!done)finish('continue');};
    if(!dialog.open)dialog.showModal();
  });
}
// Font Awesome Free gauge icon (CC BY 4.0); diagnostics contain only locally available information.
const videoTrackDiagnosticsButton = $('#videoTrackDiagnosticsButton');
videoTrackDiagnosticsButton.onclick = () => {
  const panel = $('#videoTrackDiagnostics'); panel.hidden = !panel.hidden;
  videoTrackDiagnosticsButton.setAttribute('aria-expanded', String(!panel.hidden));
};
$('#videoTrackDiagnosticsText').textContent = 'Run tracking to record diagnostics.';
$('#copyVideoTrackDiagnostics').onclick = async () => {
  try { await navigator.clipboard.writeText($('#videoTrackDiagnosticsText').textContent); $('#videoTrackDiagnosticsCopyStatus').textContent = 'Copied.'; }
  catch { $('#videoTrackDiagnosticsCopyStatus').textContent = 'Copy unavailable; select the text above to copy it.'; }
};
$('#runVideoTrack').onclick = async () => {
  const name = $('#videoTrackFile').value, folder = dir, threshold = Number($('#videoTrackThreshold').value), status = $('#videoTrackStatus');
  if (!name || !folder) return;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 255 || $('#videoTrackThreshold').value === '') { status.textContent = 'Enter a threshold between 0 and 255.'; return; }
  const settings = {resolution:Number($('#videoTrackResolution').value), radius:Number($('#videoTrackRadius').value), retryRadius:Number($('#videoTrackRetryRadius').value), retryMaxDistance:Number($('#videoTrackRetryMaxDistance').value), contrast:Number($('#videoTrackContrast').value), samples:Number($('#videoTrackSamples').value), maxDistance:Number($('#videoTrackMaxDistance').value), zoom:$('#videoTrackZoom').checked, pause:$('#videoTrackPause').checked, frameStep:$('#videoTrackFrameStep').checked, split:$('#videoTrackSplit').checked, gpu:$('#videoTrackGpu').checked, pixelRefine:$('#videoTrackPixelRefine').checked, seamThreshold:Number($('#videoTrackSeamThreshold').value)};
  const pauseFrameValue=$('#videoTrackPauseFrame').value;
  settings.pauseFrame=pauseFrameValue === '' ? null : Number(pauseFrameValue);
  if(settings.pauseFrame !== null && (!Number.isSafeInteger(settings.pauseFrame) || settings.pauseFrame < 1)) { status.textContent='Enter a whole frame number of 1 or greater.'; return; }
  const bounds = [['#videoTrackResolution',settings.resolution,64,2048],['#videoTrackRadius',settings.radius,1,25],['#videoTrackRetryRadius',settings.retryRadius,1,100],['#videoTrackRetryMaxDistance',settings.retryMaxDistance,1,10000],['#videoTrackContrast',settings.contrast,0,510],['#videoTrackSamples',settings.samples,1,100],['#videoTrackMaxDistance',settings.maxDistance,1,10000]];
  if (settings.split && ($('#videoTrackSeamThreshold').value === '' || !Number.isFinite(settings.seamThreshold) || settings.seamThreshold <= 0 || settings.seamThreshold > 100)) { status.textContent = 'Enter a discontinuity threshold greater than 0 and at most 100%.'; return; }
  if (bounds.some(([id,value,min,max]) => $(id).value === '' || !Number.isInteger(value) || value < min || value > max)) { status.textContent = 'Check the advanced tracking settings and enter whole numbers within the indicated limits.'; return; }
  settings.radius /= 100; settings.retryRadius /= 100;
  const diag = {started:performance.now(), stageStarted:performance.now(), stage:'Opening and decoder check', timings:{}, outcome:'Running', decoder:'Browser default', frames:0, uncertain:0, split:0};
  const graphics = (() => { try { const gl=document.createElement('canvas').getContext('webgl'); if(!gl)return 'WebGL unavailable'; const ext=gl.getExtension('WEBGL_debug_renderer_info'); return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER); } catch { return 'Unavailable'; } })();
  const renderDiagnostics = () => {
    const timings={...diag.timings}; if(diag.outcome==='Running') timings[diag.stage]=(timings[diag.stage]||0)+performance.now()-diag.stageStarted;
    $('#videoTrackDiagnosticsText').textContent = [
      'Tracking diagnostics', 'Status: '+diag.outcome, 'Stage: '+diag.stage, 'Video: '+name,
      'File size: '+(diag.fileSize == null ? 'unknown' : diag.fileSize+' bytes'), 'Input codec: '+(diag.codec||'unknown'),
      'Input dimensions: '+(diag.inputSize||'unknown'), 'Analysis dimensions: '+(diag.analysisSize||'unknown'), 'Output dimensions: '+(diag.outputSize||'unknown'),
      'Output scale: '+(diag.outputScale == null ? 'unknown' : (diag.outputScale*100).toFixed(1)+'%'), 'Estimated frames (packet count): '+(diag.totalFrames ?? 'unknown'),
      'Frames tracked: '+diag.frames, 'Uncertain frames: '+diag.uncertain, 'Frames with confirmed discontinuities: '+diag.split, 'Background samples: '+(diag.samples ?? 'unknown'),
      'Decoder: '+diag.decoder+' (actual hardware use is not exposed)', 'Output: VP9 / WebM; browser encoder selection',
      'Settings: '+JSON.stringify({...settings,radiusPercent:settings.radius*100,retryRadiusPercent:settings.retryRadius*100,matchTolerance:threshold, radius:undefined,retryRadius:undefined}),
      'Browser: '+navigator.userAgent, 'Logical CPU cores: '+(navigator.hardwareConcurrency||'unknown'), 'Graphics renderer: '+graphics,
      'WebGPU available: '+(!!navigator.gpu), 'Discontinuity detection: '+(diag.gpuStatus||'CPU'), 'Alignment scoring: '+(diag.gpuAlignment||'CPU'), 'Elapsed: '+((performance.now()-diag.started)/1000).toFixed(2)+' s',
      ...(diag.averageTimings ? ['Averaging implementation: '+diag.averageMode,...Object.entries(diag.averageTimings).map(([label,ms])=>'  '+label+': '+(ms/1000).toFixed(2)+' s')] : []),
      ...Object.entries(timings).map(([stage,ms])=>stage+': '+(ms/1000).toFixed(2)+' s'),
      ...(diag.error ? ['Error: '+diag.error] : []), ...(diag.reasons?.length ? ['Uncertain matches:',...diag.reasons.map(item=>item.time.toFixed(2)+' s — '+item.reasons.join('; '))] : [])
    ].join('\n');
  };
  const setStage = stage => { const now=performance.now(); diag.timings[diag.stage]=(diag.timings[diag.stage]||0)+now-diag.stageStarted; diag.stage=stage; diag.stageStarted=now; renderDiagnostics(); };
  $('#videoTrackDiagnosticsCopyStatus').textContent=''; renderDiagnostics();
  clearVideoTrackResult();
  const controls = ['#runVideoTrack','#videoTrackFile','#videoTrackThreshold','#refreshVideoTrackFiles','#videoTrackResolution','#videoTrackRadius','#videoTrackRetryRadius','#videoTrackRetryMaxDistance','#videoTrackMaxDistance','#videoTrackContrast','#videoTrackSamples','#videoTrackZoom','#videoTrackPixelRefine','#videoTrackGpu','#videoTrackPause','#videoTrackFrameStep','#videoTrackPauseFrame','#videoTrackSplit','#videoTrackSeamThreshold']; controls.forEach(id => $(id).disabled = true);
  let input, output, heatOutput, gpuSeams, gpuAlignment, averageWorker, cancelAverageWorker, cancelled = false, reviewCancel=null, stepCancel=null, stepReview=false, decodeStage = 'opening the video', decodedFrames = 0;
  const cancelButton = $('#cancelVideoTrack'); cancelButton.hidden = false; cancelButton.disabled = false;
  cancelButton.onclick = () => { cancelled = true; cancelButton.disabled = true; status.textContent = 'Cancelling…'; reviewCancel?.(); stepCancel?.(); cancelAverageWorker?.(); };
  const checkCancelled = () => { if (cancelled) throw new Error('Cancelled'); };
  try {
    const file = await (await folder.getFileHandle(name)).getFile(), m = await import('./mediabunny.mjs');
    diag.fileSize=file.size; input = new m.Input({formats:m.ALL_FORMATS,source:new m.BlobSource(file)});
    const track = await input.getPrimaryVideoTrack(); if (!track || !await track.canDecode()) throw new Error('This browser cannot decode the selected video.');
    // A supported decoder configuration can still fail at runtime on some GPUs.
    // Probe the first frame and retry with software decoding before tracking starts.
    const originalDecoderConfig = track.getDecoderConfig.bind(track);
    try { diag.codec=(await originalDecoderConfig()).codec; } catch {}
    async function probeDecoder() {
      const iterator = new m.CanvasSink(track, {poolSize:1}).canvases()[Symbol.asyncIterator]();
      try { const first = await iterator.next(); if (first.done) throw new Error('The video contains no decodable frames.'); }
      finally { await iterator.return?.(); }
    }
    status.textContent = 'Checking video decoder…'; await videoTrackYield(); checkCancelled();
    try { await probeDecoder(); }
    catch (error) {
      if (error.name !== 'EncodingError') throw error;
      checkCancelled();
      const config = await originalDecoderConfig();
      const softwareConfig = {...config, hardwareAcceleration:'prefer-software'};
      if (!(await VideoDecoder.isConfigSupported(softwareConfig)).supported) throw error;
      status.textContent = 'Retrying with software decoding…'; await videoTrackYield();
      diag.decoder='Software requested after default decoder failed'; track.getDecoderConfig = async () => softwareConfig;
      await probeDecoder();
    }
    checkCancelled();
    setStage('Counting packets'); status.textContent = 'Counting video packets…'; await videoTrackYield(); checkCancelled();
    const packetStats = await track.computePacketStats(); checkCancelled();
    // Packet count is usually the frame count, but may differ for some codecs.
    const totalFrames = packetStats.packetCount; diag.totalFrames=totalFrames;
    const sink = new m.CanvasSink(track,{poolSize:1}), positions = [];
    let heatGridScale, heatZoom=1, lastHeatTrace=[], lastHeatMatch=null, reference, referenceTransform, predicted={dx:0,dy:0,scale:1}, uncertainFrames=0, uncertainTimes=[], splitFrames=0, width, height, sw, sh, transform = {x:0,y:0,scale:1};
    const live=$('#videoTrackLive'), liveCtx=live.getContext('2d'), heatCanvas=$('#videoTrackHeatmap'), heatTarget=new m.BufferTarget();
    const drawHeatmap=()=>{if(heatGridScale)videoTrackDrawLiveHeatmap(heatCanvas,lastHeatTrace,lastHeatMatch,width/sw,height/sh,heatGridScale*heatZoom);};
    const setHeatZoom=value=>{heatZoom=Math.max(1,Math.min(32,value));$('#videoTrackHeatmapZoomLevel').textContent=`${Math.round(heatZoom*100)}%`;$('#videoTrackHeatmapZoomOut').disabled=heatZoom<=1;$('#videoTrackHeatmapZoomIn').disabled=heatZoom>=32;drawHeatmap();};
    $('#videoTrackHeatmapZoomIn').onclick=()=>setHeatZoom(heatZoom*1.5);
    $('#videoTrackHeatmapZoomOut').onclick=()=>setHeatZoom(heatZoom/1.5);
    $('#videoTrackHeatmapZoomReset').onclick=()=>setHeatZoom(1);
    heatCanvas.onwheel=event=>{event.preventDefault();setHeatZoom(heatZoom*(event.deltaY<0?1.5:1/1.5));};
    setHeatZoom(1);
    heatOutput=new m.Output({format:new m.WebMOutputFormat(),target:heatTarget});const heatSource=new m.CanvasSource(heatCanvas,{codec:'vp9',bitrate:m.QUALITY_HIGH});heatOutput.addVideoTrack(heatSource);await heatOutput.start();
    liveCtx.clearRect(0,0,live.width,live.height);$('#videoTrackLiveSection').hidden=false;
    const nextFrameButton=$('#videoTrackNextFrame');nextFrameButton.hidden=!settings.frameStep;nextFrameButton.disabled=true;
    // Fixed-resolution tiles preserve earlier pixels as the visible area expands.
    const previewTiles=new Map(), tileSize=512;
    let bounds=null, previewScale=null;
    function showTrackedFrame(frame, p) {
      if(previewScale===null) previewScale=Math.min(1,1024/Math.max(width,height));
      const left=p.x, right=p.x+width*p.scale, top=p.y+p.top*p.scale, bottom=p.y+p.bottom*p.scale;
      bounds=bounds ? {left:Math.min(bounds.left,left),top:Math.min(bounds.top,top),right:Math.max(bounds.right,right),bottom:Math.max(bounds.bottom,bottom)} : {left,top,right,bottom};
      const x0=Math.floor(left*previewScale/tileSize),x1=Math.ceil(right*previewScale/tileSize)-1;
      const y0=Math.floor(top*previewScale/tileSize),y1=Math.ceil(bottom*previewScale/tileSize)-1;
      for(let ty=y0;ty<=y1;ty++)for(let tx=x0;tx<=x1;tx++) {
        const key=tx+','+ty;let tile=previewTiles.get(key);
        if(!tile){const canvas=document.createElement('canvas');canvas.width=canvas.height=tileSize;tile={canvas,ctx:canvas.getContext('2d'),tx,ty};previewTiles.set(key,tile);}
        tile.ctx.drawImage(frame.canvas,0,p.top,width,p.bottom-p.top,left*previewScale-tx*tileSize,top*previewScale-ty*tileSize,(right-left)*previewScale,(bottom-top)*previewScale);
      }
      const scale=Math.min(live.width/(bounds.right-bounds.left),live.height/(bounds.bottom-bounds.top))*.9;
      const x=(live.width-(bounds.right-bounds.left)*scale)/2-bounds.left*scale;
      const y=(live.height-(bounds.bottom-bounds.top)*scale)/2-bounds.top*scale;
      liveCtx.clearRect(0,0,live.width,live.height);
      for(const tile of previewTiles.values()) liveCtx.drawImage(tile.canvas,x+tile.tx*tileSize/previewScale*scale,y+tile.ty*tileSize/previewScale*scale,tileSize/previewScale*scale,tileSize/previewScale*scale);
    }
    if(settings.gpu) { try { gpuAlignment=await createVideoTrackGpuAlignment(); diag.gpuAlignment='WebGPU local search'; } catch(error) { diag.gpuAlignment='CPU fallback: '+error.message; } } else diag.gpuAlignment='CPU';
    if(settings.gpu && settings.split) { try { gpuSeams=await createVideoTrackGpuSeams(); diag.gpuStatus='WebGPU'; } catch(error) { diag.gpuStatus='CPU fallback: '+error.message; } } else diag.gpuStatus=settings.gpu?'CPU (discontinuity detection disabled)':'CPU';
    setStage('Tracking and decoding'); decodeStage = 'tracking'; decodedFrames = 0;
    const trackingStarted=performance.now(); let trackingPauseMs=0, ignoredSplitRows=[];
    for await (const frame of sink.canvases()) {
      checkCancelled();
      if(settings.frameStep && positions.length) {
        status.textContent=`Frame ${positions.length} processed. Select Next frame to continue.`;
        const pauseStarted=performance.now();nextFrameButton.disabled=false;
        await new Promise(resolve=>{
          const finish=()=>{document.removeEventListener('keydown',onKeyDown);nextFrameButton.disabled=true;nextFrameButton.onclick=null;stepCancel=null;resolve();};
          const onKeyDown=event=>{
            if(event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || (event.key!=='ArrowRight' && event.key!=='Enter') || document.querySelector('dialog[open]'))return;
            const target=event.target;
            if(target instanceof Element && (target.isContentEditable || (target.closest('input,select,textarea,button,a,[contenteditable]') && target!==nextFrameButton)))return;
            event.preventDefault();finish();
          };
          document.addEventListener('keydown',onKeyDown);nextFrameButton.onclick=finish;stepCancel=finish;
        });
        trackingPauseMs+=performance.now()-pauseStarted;checkCancelled();
      }
      decodedFrames++;
      if (!width) { width=frame.canvas.width; height=frame.canvas.height; const ratio=Math.min(1,settings.resolution/Math.max(width,height)); sw=Math.max(1,Math.round(width*ratio)); sh=Math.max(1,Math.round(height*ratio)); const maxRadius=Math.max(10,Math.round(Math.min(sw,sh)*Math.max(settings.radius,settings.retryRadius))); heatGridScale=Math.min((heatCanvas.width-56)/(2*(Math.max(maxRadius,Math.round(sw*.4))+2)*width/sw),(heatCanvas.height-56)/(2*(Math.max(maxRadius,Math.round(sh*.4))+2)*height/sh)); }
      diag.inputSize=width+' × '+height; diag.analysisSize=sw+' × '+sh;
      if (frame.canvas.width !== width || frame.canvas.height !== height) throw new Error('Video dimensions changed during processing.');
      const current = videoTrackGray(frame.canvas,sw,sh);
      let seamCandidates=[]; if(settings.split) { if(gpuSeams) { try { seamCandidates=await gpuSeams.detect(frame.canvas,settings.seamThreshold); } catch(error) { gpuSeams.destroy(); gpuSeams=null; diag.gpuStatus='CPU fallback: '+error.message; seamCandidates=videoTrackSeams(frame.canvas,settings.seamThreshold); } } else seamCandidates=videoTrackSeams(frame.canvas,settings.seamThreshold); }
      // Track each ignored line only while a nearby detection persists in consecutive frames.
      ignoredSplitRows=videoTrackPersistIgnoredRows(ignoredSplitRows,seamCandidates);
      const detectedCandidates=seamCandidates;
      let forceUnsplit=ignoredSplitRows.length>0, reprocessed=false;
      const startingReference=reference, startingReferenceTransform=referenceTransform, startingTransform={...transform}, startingPredicted={...predicted};
      let seams, blocks, frameUncertain, matchUncertain, seamUncertain, heatTrace=[], heatMatch=null;
      while(true) {
      reference=startingReference;referenceTransform=startingReferenceTransform;transform={...startingTransform};predicted={...startingPredicted};
      seamCandidates=forceUnsplit ? [] : detectedCandidates.map(c=>({...c,threshold:settings.seamThreshold,status:'unconfirmed'}));
      seams=seamCandidates.map(c=>c.row);
      const edges=[0,...seams,height]; blocks=[];
      frameUncertain=false; matchUncertain=false; seamUncertain=false; let uncertaintyReasons=[], reviewMatches=[];
      const reviewReference=reference;
      if (reference) {
        const searchAnchor={...predicted}, previousTransform={...transform};
        let match;
        for(let attempt=0;attempt<2;attempt++) {
        const attemptRadius=attempt ? settings.retryRadius : settings.radius;
        const matchSettings={...settings,radius:attemptRadius,maxDistance:attempt ? settings.retryMaxDistance : settings.maxDistance,searchAnchor,sourcePixelX:width/sw,sourcePixelY:height/sh};
        const wholeTrace=[];
        const largestIndex=seams.length ? edges.slice(0,-1).reduce((best,top,i)=>edges[i+1]-top>edges[best+1]-edges[best]?i:best,0) : -1;
        const largestRange=seams.length ? [edges[largestIndex]*sh/height,edges[largestIndex+1]*sh/height] : null;
        let gpuScores;
        if(gpuAlignment) { try {
          const points=videoTrackFeatures(current,sw,sh,settings.contrast).filter(p=>!largestRange || (p.y>=largestRange[0]+2 && p.y<largestRange[1]-2));
          if(points.length>=12) gpuScores=await gpuAlignment.score(reference,points,sw,sh,predicted,Math.max(10,Math.round(Math.min(sw,sh)*attemptRadius)));
        } catch(error) { gpuAlignment.destroy(); gpuAlignment=null; diag.gpuAlignment='CPU fallback: '+error.message; } }
        match=videoTrackMatch(reference,current,sw,sh,searchAnchor,threshold,{...matchSettings,...(largestRange ? {rowRange:largestRange} : {}),trace:wholeTrace,gpuScores});
        heatTrace=wholeTrace;heatMatch=match;lastHeatTrace=heatTrace;lastHeatMatch=heatMatch;drawHeatmap();
        const matchName=seams.length ? `Largest block: rows ${edges[largestIndex]}–${edges[largestIndex+1]-1}` : 'Whole frame';
        if(wholeTrace) reviewMatches.push({name:matchName,match,trace:wholeTrace,rowRange:largestRange});
        // Keep the last reliable transform when the main match is ambiguous.
        if(!match.uncertain) {
          transform={x:referenceTransform.x+referenceTransform.scale*match.dx*width/sw,y:referenceTransform.y+referenceTransform.scale*match.dy*height/sh,scale:referenceTransform.scale*match.scale};
          predicted={dx:match.dx,dy:match.dy,scale:match.scale};
        }
        frameUncertain=match.uncertain; matchUncertain=match.uncertain;
        if(match.uncertain) uncertaintyReasons.push(matchName+': '+match.reason);
        for(let i=0;i<edges.length-1;i++) {
          const top=edges[i], bottom=edges[i+1]; let blockTransform=transform;
          if(seams.length && i!==largestIndex) {
            const blockTrace=(settings.pause || positions.length+1===settings.pauseFrame || stepReview) ? [] : null, rowRange=[top*sh/height,bottom*sh/height];
            const blockMatch=match.uncertain ? {dx:searchAnchor.dx,dy:searchAnchor.dy,scale:searchAnchor.scale,uncertain:true,score:Infinity,reason:'largest block match is uncertain'} : videoTrackDirectionalMatch(reference,current,sw,sh,searchAnchor,match,rowRange,threshold,{...matchSettings,trace:blockTrace});
            if(blockTrace) reviewMatches.push({name:`Rows ${top}–${bottom-1}`,match:blockMatch,trace:blockTrace,rowRange});
            if(blockMatch.uncertain) {frameUncertain=true;seamUncertain=true;uncertaintyReasons.push(`candidate near rows ${top}–${bottom-1} unconfirmed: ${blockMatch.reason}`);}
            else {
              const difference=Math.hypot((blockMatch.dx-match.dx)*width/sw,(blockMatch.dy-match.dy)*height/sh);
              if(difference>=Math.max(3,width/sw,height/sh)) {
                if(i>0) seamCandidates[i-1].status='confirmed';
                if(i<seamCandidates.length) seamCandidates[i].status='confirmed';
              }
            }
            if(!blockMatch.uncertain && Math.hypot((blockMatch.dx-match.dx)*width/sw,(blockMatch.dy-match.dy)*height/sh)>=Math.max(3,width/sw,height/sh)) blockTransform={x:referenceTransform.x+referenceTransform.scale*blockMatch.dx*width/sw,y:referenceTransform.y+referenceTransform.scale*blockMatch.dy*height/sh,scale:referenceTransform.scale*blockMatch.scale};
          }
          blocks.push({...blockTransform,top,bottom});
        }
        if(!frameUncertain || attempt===1) break;
        // Retry the same frame from the last reliable state using the configured retry settings.
        transform={...previousTransform}; predicted={...searchAnchor};
        blocks.length=0; frameUncertain=false; matchUncertain=false; seamUncertain=false; uncertaintyReasons=[]; reviewMatches=[]; seamCandidates.forEach(c=>c.status='unconfirmed');
        }
      } else {
        reference=current;referenceTransform={...transform};
        for(let i=0;i<edges.length-1;i++) blocks.push({...transform,top:edges[i],bottom:edges[i+1]});
        // The first frame is a reference, not a failed match. Candidates need a later frame for evidence.
        seamUncertain=seams.length>0;
      }
      if(reference && positions.length && seamCandidates.length && !seamUncertain && !matchUncertain) seamCandidates.forEach(c=>{if(c.status==='unconfirmed')c.status='not supported';});
      if((frameUncertain && settings.pause) || (!reprocessed && (positions.length+1===settings.pauseFrame || stepReview))) {
        status.textContent=`Paused at ${Math.max(0,frame.timestamp-(positions[0]?.timestamp ?? frame.timestamp)).toFixed(2)} s for review.`;
        const reviewStarted=performance.now();
        const reviewAction=await videoTrackReviewFrame({frame,frameNumber:positions.length+1,current,reference:reviewReference,matches:reviewMatches,width:sw,height:sh,sourceWidth:width,sourceHeight:height,reasons:uncertaintyReasons,seamCandidates,canDontSplit:seams.length>0,setCancel:fn=>{reviewCancel=fn;},cancel:()=>{cancelled=true;}});
        trackingPauseMs+=performance.now()-reviewStarted;
        if(reviewAction!=='next') reviewCancel=null; checkCancelled(); stepReview=reviewAction==='next';
        if(reviewAction==='dont-split') {
          ignoredSplitRows=seams.slice(); forceUnsplit=true; reprocessed=true;
          continue;
        }
      }
      if(seamCandidates.some(c=>c.status==='confirmed')) splitFrames++;
      if(positions.length===1 && positions[0].initialCandidates) {
        // Only use the initial reference for averaging when the next frame supplies reliable evidence.
        const initialRows=positions[0].initialCandidates;
        const checked=initialRows.every(row=>seamCandidates.some(c=>Math.abs(c.row-row)<=4 && c.status==='not supported'));
        positions[0].backgroundUncertain=frameUncertain || !checked;
      }
      if(frameUncertain){
        uncertainFrames++;
        const item={time:Math.max(0,frame.timestamp-(positions[0]?.timestamp ?? frame.timestamp)),reasons:uncertaintyReasons};
        uncertainTimes.push(item);
        const details=$('#videoTrackUncertain'), list=$('#videoTrackUncertainList');
        details.hidden=false;
        list.textContent+=`${item.time.toFixed(2)} s — ${item.reasons.join('; ')}\n`;
      }
      break;
      }
      lastHeatTrace=heatTrace;lastHeatMatch=heatMatch;drawHeatmap();
      await heatSource.add(Math.max(0,frame.timestamp-(positions[0]?.timestamp ?? frame.timestamp)),frame.duration);
      if (blocks.some(p=>!Number.isFinite(p.scale) || p.scale < .02 || p.scale > 50)) throw new Error('Tracking produced an impractical scale. Try a different threshold or video.');
      // Build the next reference from this frame in the largest block's coordinate
      // system, placing split blocks at their independently aligned positions.
      if(seams.length) {
        const aligned=document.createElement('canvas'); aligned.width=sw; aligned.height=sh;
        const ctx=aligned.getContext('2d');ctx.fillStyle='black';ctx.fillRect(0,0,sw,sh);
        for(const block of blocks) {
          const relativeScale=block.scale/transform.scale;
          const x=(block.x-transform.x)/transform.scale*sw/width;
          const y=((block.y-transform.y)/transform.scale+block.top*relativeScale)*sh/height;
          ctx.drawImage(frame.canvas,0,block.top,width,block.bottom-block.top,x,y,sw*relativeScale,(block.bottom-block.top)*sh/height*relativeScale);
        }
        reference=videoTrackGray(aligned,sw,sh);
      } else reference=current;
      referenceTransform={...transform};predicted={dx:0,dy:0,scale:1};
      positions.push({...transform,blocks,uncertain:frameUncertain,matchUncertain,seamUncertain,initialCandidates:!positions.length && seams.length ? [...seams] : null,backgroundUncertain:frameUncertain || (!positions.length && !!seams.length),timestamp:frame.timestamp,duration:frame.duration}); diag.frames=positions.length; diag.uncertain=uncertainFrames; diag.split=splitFrames; diag.reasons=uncertainTimes;
      for(const block of blocks) showTrackedFrame(frame,block);
      const remainingSeconds=totalFrames ? Math.max(0,Math.ceil((performance.now()-trackingStarted-trackingPauseMs)/1000/positions.length*(totalFrames-positions.length))) : null;
      const etc=remainingSeconds===null ? '' : ` — tracking ETC ${Math.floor(remainingSeconds/60)}m ${String(remainingSeconds%60).padStart(2,'0')}s`;
      status.textContent=`Tracking frame ${positions.length}${totalFrames ? `/${totalFrames} (${Math.min(100,positions.length/totalFrames*100).toFixed(1)}%)${etc}` : ''}… ${uncertainFrames} uncertain frames; ${splitFrames} confirmed splits.`; await videoTrackYield(); if(positions.length%10===0)renderDiagnostics();
    }
    nextFrameButton.hidden=true;nextFrameButton.disabled=true;nextFrameButton.onclick=null;
    if (!positions.length) throw new Error('The video contains no decodable frames.');
    await heatOutput.finalize();checkCancelled();
    videoTrackHeatmapUrl=URL.createObjectURL(new Blob([heatTarget.buffer],{type:'video/webm'}));
    $('#videoTrackHeatmapVideo').src=videoTrackHeatmapUrl;$('#videoTrackHeatmapVideo').style.display='block';$('#videoTrackHeatmap').style.display='none';$('#videoTrackHeatmapZoomControls').hidden=true;heatCanvas.onwheel=null;
    let minX=Infinity,minY=Infinity,maxX=-Infinity,maxY=-Infinity,minScale=Infinity;
    for(const frame of positions) for(const p of frame.blocks){minX=Math.min(minX,p.x);minY=Math.min(minY,p.y+p.top*p.scale);maxX=Math.max(maxX,p.x+width*p.scale);maxY=Math.max(maxY,p.y+p.bottom*p.scale);minScale=Math.min(minScale,p.scale);}
    // Downscale the whole output uniformly when the full-resolution mosaic exceeds
    // the memory budget. Keep even dimensions for the video encoder.
    const nativeWidth=(maxX-minX)/minScale, nativeHeight=(maxY-minY)/minScale;
    if (!Number.isFinite(nativeWidth*nativeHeight) || nativeWidth<=0 || nativeHeight<=0) throw new Error('Could not determine the tracked canvas size.');
    const dimensions = scale => [Math.ceil(nativeWidth*scale/2)*2, Math.ceil(nativeHeight*scale/2)*2];
    const fits = scale => { const [w,h]=dimensions(scale); return w<=16384 && h<=16384 && w*h<=16000000; };
    let outputScale=1;
    if (!fits(1)) {
      let low=0, high=1;
      for(let i=0;i<50;i++){const mid=(low+high)/2;if(fits(mid))low=mid;else high=mid;}
      outputScale=low;
    }
    if (!(outputScale>0)) throw new Error('Could not fit the tracked canvas within the output size limit.');
    const [outWidth,outHeight]=dimensions(outputScale); diag.outputSize=outWidth+' × '+outHeight; diag.outputScale=outputScale;
    minScale /= outputScale;
    const groups=new Map();
    positions.forEach((p,i)=>{if(p.backgroundUncertain) return; const key=`${Math.round(p.x/2)},${Math.round(p.y/2)},${Math.round(p.scale*1000)}`; if(!groups.has(key)) groups.set(key,[]); groups.get(key).push(i)});
    const chosen=new Set(); for(const indices of groups.values()) {const n=Math.min(settings.samples,indices.length); for(let i=0;i<n;i++) chosen.add(indices[Math.floor((i+.5)*indices.length/n)]);}
    diag.samples=chosen.size; if(!chosen.size) throw new Error('No frames could be aligned confidently enough to create a background.');
    let index=0;
    setStage('Background averaging and decoding'); status.textContent=`Averaging ${chosen.size} sampled frames…`; await videoTrackYield();
    decodeStage = 'averaging'; decodedFrames = 0;
    const avgTimes=diag.averageTimings={'Decoder wait':0,'Frame bitmap creation':0,'Worker round trip (includes draw and accumulation)':0,'Canvas draw and readback':0,'Pixel accumulation':0,'Cooperative yield wait':0,'Worker final pixel conversion':0,'Average image creation (includes conversion)':0,'PNG encoding':0};
    diag.averageMode='Main thread fallback';
    let workerCall, pendingWorker, workerSerial=0;
    try {
      if(typeof Worker==='undefined' || typeof OffscreenCanvas==='undefined' || typeof createImageBitmap==='undefined') throw new Error('Required worker canvas or bitmap support unavailable');
      // Probe the transferable canvas path before committing to the worker.
      const probe=document.createElement('canvas');probe.width=probe.height=1;
      const bitmap=await createImageBitmap(probe);bitmap.close();
      averageWorker=new Worker('./video-average-worker.js');
      workerCall=(type,data={},transfer=[])=>new Promise((resolve,reject)=>{
        const id=++workerSerial; pendingWorker={id,resolve,reject};
        try {averageWorker.postMessage({id,type,...data},transfer);} catch(error){pendingWorker=null;reject(error);}
      });
      averageWorker.onmessage=event=>{const msg=event.data;if(!pendingWorker || msg.id!==pendingWorker.id)return;const p=pendingWorker;pendingWorker=null;msg.error ? p.reject(new Error(msg.error)) : p.resolve(msg);};
      averageWorker.onerror=event=>{if(pendingWorker){const p=pendingWorker;pendingWorker=null;p.reject(new Error(event.message || 'Averaging worker failed'));}};
      cancelAverageWorker=()=>{averageWorker?.terminate();averageWorker=null;if(pendingWorker){const p=pendingWorker;pendingWorker=null;p.reject(new Error('Cancelled'));}};
      await workerCall('init',{width:outWidth,height:outHeight,sourceWidth:width,minX,minY,minScale});
      diag.averageMode='Worker with OffscreenCanvas and transferable ImageBitmap';
    } catch(error) {
      if(cancelled)throw error;
      averageWorker?.terminate();averageWorker=null;cancelAverageWorker=null;workerCall=null;
      diag.averageMode='Main thread fallback: '+error.message;
    }
    let sums,counts,tctx;
    if(!workerCall) {
      sums=new Float32Array(outWidth*outHeight*3);counts=new Uint32Array(outWidth*outHeight);
      const temp=document.createElement('canvas');temp.width=outWidth;temp.height=outHeight;
      tctx=temp.getContext('2d',{willReadFrequently:true});
    }
    const iterator=sink.canvases()[Symbol.asyncIterator]();
    let nextYield=performance.now()+25;
    try {
      while(true) {
        checkCancelled();let started=performance.now();const result=await iterator.next();avgTimes['Decoder wait']+=performance.now()-started;
        if(result.done)break;
        const frame=result.value;decodedFrames++;const p=positions[index];
        if(chosen.has(index)) {
          if(workerCall) {
            started=performance.now();const bitmap=await createImageBitmap(frame.canvas);avgTimes['Frame bitmap creation']+=performance.now()-started;
            if(cancelled){bitmap.close();checkCancelled();}started=performance.now();await workerCall('frame',{bitmap,blocks:p.blocks},[bitmap]);avgTimes['Worker round trip (includes draw and accumulation)']+=performance.now()-started;
          } else for(const block of p.blocks) {
            const x=(block.x-minX)/minScale,y=(block.y+block.top*block.scale-minY)/minScale,w=width*block.scale/minScale,h=(block.bottom-block.top)*block.scale/minScale;
            const left=Math.max(0,Math.floor(x)),top=Math.max(0,Math.floor(y)),right=Math.min(outWidth,Math.ceil(x+w)),bottom=Math.min(outHeight,Math.ceil(y+h));
            if(right<=left || bottom<=top)continue;
            started=performance.now();tctx.clearRect(left,top,right-left,bottom-top);tctx.drawImage(frame.canvas,0,block.top,width,block.bottom-block.top,x,y,w,h);
            const pixels=tctx.getImageData(left,top,right-left,bottom-top).data;avgTimes['Canvas draw and readback']+=performance.now()-started;
            started=performance.now();
            for(let yy=top;yy<bottom;yy++) {
              for(let xx=left;xx<right;xx++){const j=((yy-top)*(right-left)+xx-left)*4;if(!pixels[j+3])continue;const k=yy*outWidth+xx;counts[k]++;sums[k*3]+=pixels[j];sums[k*3+1]+=pixels[j+1];sums[k*3+2]+=pixels[j+2];}
              if(performance.now()>=nextYield){avgTimes['Pixel accumulation']+=performance.now()-started;const t=performance.now();await videoTrackYield();avgTimes['Cooperative yield wait']+=performance.now()-t;checkCancelled();nextYield=performance.now()+25;started=performance.now();}
            }
            avgTimes['Pixel accumulation']+=performance.now()-started;
          }
        }
        index++;if(index%10===0){status.textContent=`Averaging frames: ${index} / ${positions.length}…`;const t=performance.now();await videoTrackYield();avgTimes['Cooperative yield wait']+=performance.now()-t;}
      }
    } finally {await iterator.return?.();}
    const average=$('#videoAverage');average.width=outWidth;average.height=outHeight;const actx=average.getContext('2d');
    let image,started=performance.now();
    if(workerCall) {
      const result=await workerCall('finish');
      avgTimes['Canvas draw and readback']=result.timings.drawRead;avgTimes['Pixel accumulation']=result.timings.accumulate;avgTimes['Worker final pixel conversion']=result.timings.finalize;
      image=new ImageData(new Uint8ClampedArray(result.pixels),outWidth,outHeight);
      averageWorker.terminate();averageWorker=null;cancelAverageWorker=null;
    } else {
      image=actx.createImageData(outWidth,outHeight);
      for(let i=0;i<counts.length;i++){if(i%262144===0){await videoTrackYield();checkCancelled();}if(counts[i]){image.data[i*4]=sums[i*3]/counts[i];image.data[i*4+1]=sums[i*3+1]/counts[i];image.data[i*4+2]=sums[i*3+2]/counts[i];image.data[i*4+3]=255;}}
    }
    actx.putImageData(image,0,0);avgTimes['Average image creation (includes conversion)']+=performance.now()-started;
    started=performance.now();const png=await new Promise(resolve=>average.toBlob(resolve,'image/png'));avgTimes['PNG encoding']+=performance.now()-started;if(!png)throw new Error('Could not create the averaged image.');
    const canvas=document.createElement('canvas');canvas.width=outWidth;canvas.height=outHeight;const ctx=canvas.getContext('2d'),target=new m.BufferTarget();
    setStage('Rendering and encoding'); output=new m.Output({format:new m.WebMOutputFormat(),target});const source=new m.CanvasSource(canvas,{codec:'vp9',bitrate:m.QUALITY_HIGH});output.addVideoTrack(source);await output.start();index=0;
    decodeStage = 'rendering'; decodedFrames = 0;
    for await (const frame of sink.canvases()) {checkCancelled();decodedFrames++;const p=positions[index];ctx.fillStyle='#000';ctx.fillRect(0,0,outWidth,outHeight);ctx.drawImage(average,0,0);for(const block of p.blocks) ctx.drawImage(frame.canvas,0,block.top,width,block.bottom-block.top,(block.x-minX)/minScale,(block.y+block.top*block.scale-minY)/minScale,width*block.scale/minScale,(block.bottom-block.top)*block.scale/minScale);liveCtx.clearRect(0,0,live.width,live.height);const fit=Math.min(live.width/outWidth,live.height/outHeight);liveCtx.drawImage(canvas,(live.width-outWidth*fit)/2,(live.height-outHeight*fit)/2,outWidth*fit,outHeight*fit);await source.add(Math.max(0,frame.timestamp-positions[0].timestamp),frame.duration);index++;if(index%10===0){status.textContent=`Rendering frame ${index} / ${positions.length}…`;await videoTrackYield();}}
    checkCancelled();setStage('Finalising video');status.textContent='Finishing video…';await output.finalize();checkCancelled();
    videoTrackBlob=new Blob([target.buffer],{type:'video/webm'});videoTrackUrl=URL.createObjectURL(videoTrackBlob);videoAverageUrl=URL.createObjectURL(png);
    $('#videoTrackPreview').src=videoTrackUrl;$('#videoTrackPreview').style.display='block';$('#videoAverageSection').hidden=false;
    videoTrackFrameBounds={version:1,width:outWidth,height:outHeight,sourceWidth:width,sourceHeight:height,frames:positions.map(p=>({timestamp:Math.max(0,p.timestamp-positions[0].timestamp),duration:p.duration,blocks:p.blocks.map(b=>({x:(b.x-minX)/minScale,y:(b.y+b.top*b.scale-minY)/minScale,width:width*b.scale/minScale,height:(b.bottom-b.top)*b.scale/minScale}))}))};
    const base=file.name.replace(/\.[^.]+$/,'');videoTrackName='Video_tracked_'+base+'.webm';
    $('#downloadVideoTrack').onclick=()=>{const a=document.createElement('a');a.href=videoTrackUrl;a.download=base+'_tracked.webm';a.click()};
    $('#downloadVideoAverage').onclick=()=>{const a=document.createElement('a');a.href=videoAverageUrl;a.download=base+'_average.png';a.click()};
    $('#downloadVideoTrack').disabled=$('#saveVideoTrack').disabled=$('#downloadVideoAverage').disabled=false;
    if(uncertainTimes.length){$('#videoTrackUncertain').hidden=false;$('#videoTrackUncertainList').textContent=uncertainTimes.map(item=>`${item.time.toFixed(2)} s — ${item.reasons.join('; ')}`).join('\n');}
    status.textContent=`Finished ${positions.length} frames at ${outWidth} × ${outHeight} pixels${outputScale<1 ? ` (reduced to ${(outputScale*100).toFixed(1)}% to fit the canvas)` : ''}. The background uses ${chosen.size} sampled frames. ${uncertainFrames} frames were uncertain and excluded from the background; the starting reference may also be excluded until its candidates are checked. ${splitFrames} frames had confirmed discontinuities.`;
    diag.outcome='Completed';
  } catch(error) {diag.outcome=cancelled?'Cancelled':'Failed'; diag.error=cancelled?null:(error.name+': '+error.message); if(output && output.state==='started')try{await output.cancel()}catch{} if(heatOutput && heatOutput.state==='started')try{await heatOutput.cancel()}catch{} if(cancelled) status.textContent='Processing cancelled.'; else {status.textContent=error.name==='EncodingError' ? `Could not decode the video while ${decodeStage} (after ${decodedFrames} frames). Try playing the file or converting it to a new WebM or MP4, then try again.` : 'Could not track video: '+error.message;console.error(error);}}
  finally {$('#videoTrackHeatmap').onwheel=null;$('#videoTrackHeatmapZoomIn').onclick=$('#videoTrackHeatmapZoomOut').onclick=$('#videoTrackHeatmapZoomReset').onclick=null;const nextFrameButton=$('#videoTrackNextFrame');nextFrameButton.hidden=true;nextFrameButton.disabled=true;nextFrameButton.onclick=null;const reviewDialog=$('#videoTrackReview'); if(reviewDialog.open)reviewDialog.close(); reviewDialog.onkeydown=null; gpuAlignment?.destroy(); gpuSeams?.destroy(); averageWorker?.terminate(); cancelAverageWorker=null; setStage('Finished'); renderDiagnostics(); cancelButton.hidden=true;cancelButton.onclick=null;input?.dispose();controls.forEach(id=>$(id).disabled=false);$('#runVideoTrack').disabled=!$('#videoTrackFile').value;}
};

$('#saveVideoTrack').onclick = async () => {
  const result = videoTrackBlob, name = videoTrackName, folder = dir, button = $('#saveVideoTrack'), status = $('#videoTrackStatus');
  if (!result || !name) return;
  if (!folder) { status.textContent = 'Connect a folder before saving.'; return; }
  button.disabled = true;
  try {
    const filename = await uniqueName(folder, name);
    const handle = await folder.getFileHandle(filename, {create:true});
    const writer = await handle.createWritable();
    try { await writer.write(result); await writer.close(); }
    catch (error) { try { await writer.abort(); } catch {} throw error; }
    const metadataHandle = await folder.getFileHandle(filename + '.frames.json', {create:true});
    const metadataWriter = await metadataHandle.createWritable();
    try { await metadataWriter.write(JSON.stringify(videoTrackFrameBounds)); await metadataWriter.close(); }
    catch (error) { try { await metadataWriter.abort(); } catch {} throw error; }
    status.textContent = 'Saved “' + filename + '” and its frame boundaries to ' + folder.name + '.';
  } catch (error) { status.textContent = 'Could not save tracked video: ' + error.message; }
  finally { button.disabled = !videoTrackBlob; }
};
