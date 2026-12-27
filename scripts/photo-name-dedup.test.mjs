import test from "node:test";
import assert from "node:assert/strict";
import {findOrCreateNamedPhoto, photoNameScope, originalPhotoNameKey, isSameStoredPhoto, driveLinkId} from "../app/lib/photoNameDedup.ts";
function mock() {
 const items=new Map(), reservations=new Map();
 let n=0, creates=0;
 const drive={files:{
   async get({fileId}){ if(!items.has(fileId)) throw {code:404}; return {data:items.get(fileId)}; },
   async list({q,pageToken}) { const parent=q.split("'")[1]; const all=[...items.values()].filter(f=>f.parents.includes(parent)); return {data:{files:all}}; },
   async generateIds(){return {data:{ids:["new-"+(++n)]}}}
 }};
 const reserve=async(key,folderId,serviceDate,chooseId)=>{
   if(!reservations.has(key)){
     const fileId=await chooseId();
     if(!reservations.has(key)) reservations.set(key,{fileId,folderId,serviceDate});
   }
   return reservations.get(key);
 };
 const upload=(originalName,folderId="site1",serviceDate="2026-12-27",weekFolderId="week1", source="manual")=>findOrCreateNamedPhoto({
   drive,folderId,serviceDate,weekFolderId,originalName,reserve,
   create:async(id,scope)=>{if(items.has(id))throw {code:409}; creates++; const file={id,name:serviceDate+"_uploaded-2026-12-27T12-00-00-0600_"+originalName,parents:[weekFolderId],mimeType:"image/jpeg",appProperties:{originalNameKey:scope,source}}; items.set(id,file); return file;}
 });
 return {items,drive,reserve,upload,creates:()=>creates};
}
test("same initial name, compressed extension and case across manual/HCP uses one ID",async()=>{
 const m=mock();
 const a=await m.upload("IMG_1234.HEIC");
 const b=await m.upload("img_1234.jpg","site1","2026-12-27","week1","HCP");
 assert.equal(a.file.id,b.file.id);assert.equal(b.alreadyStored,true);assert.equal(m.creates(),1);
});
test("legacy renamed file in same week is reused; different file/date/site remain allowed",async()=>{
 const m=mock();m.items.set("old",{id:"old",name:"2026-12-27_UPLOADED-2026-12-27T11-59-01-0600_IMG_100.jpeg",parents:["week1"],mimeType:"image/jpeg"});
 assert.equal((await m.upload("img_100.heic")).file.id,"old");
 for(const args of [["IMG_101.jpg"],["IMG_100.jpg","site1","2026-12-26"],["IMG_100.jpg","site2","2026-12-27","week2"]]) assert.equal((await m.upload(...args)).alreadyStored,false);
 assert.equal(m.creates(),3);
});
test("simultaneous requests reserve a single physical Drive ID",async()=>{
 const m=mock();
 const got=await Promise.all(Array.from({length:8},(_,i)=>m.upload("IMG_88.jpg","site1","2026-12-27","week1",i%2?"HCP":"manual")));
 assert.equal(new Set(got.map(r=>r.file.id)).size,1);assert.equal(m.creates(),1);
});
test("unknown source names get unique fallback keys; no prefix-only suppression",()=>{
 assert.notEqual(originalPhotoNameKey("IMG_1.jpg"),originalPhotoNameKey("IMG_2.jpg"));
 assert.notEqual(photoNameScope("a","2026-12-27","Housecall-Pro-photo-abc.jpg"),photoNameScope("a","2026-12-27","Housecall-Pro-photo-def.jpg"));
 assert.equal(driveLinkId("https://drive.google.com/open?id=abc_123"),"abc_123");
 assert.equal(driveLinkId("https://drive.google.com/file/d/abc_123/view"),"abc_123");
});
test("don't accept an unrelated or trashed reserved file",async()=>{
 const m=mock(); const a=await m.upload("IMG_1.jpg");
 m.items.get(a.file.id).trashed=true;
 await assert.rejects(m.upload("IMG_1.jpg"),/does not match/);
 assert.equal(m.creates(),1);
});
test("failed listing never creates an unchecked file",async()=>{
 const m=mock();m.drive.files.list=async()=>({data:{incompleteSearch:true}});
 await assert.rejects(m.upload("IMG_1.jpg"),/incomplete/);assert.equal(m.creates(),0);
});

test("a Drive-exported stamped filename retains the initial basename",()=>{
 assert.equal(originalPhotoNameKey("2026-12-27_UPLOADED-2026-12-27T11-59-01-0600_IMG_100.jpeg"), originalPhotoNameKey("IMG_100.HEIC"));
});
