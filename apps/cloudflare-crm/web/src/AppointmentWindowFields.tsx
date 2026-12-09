import {useState,useMemo} from "react";
import {FormGrid,SelectField,TextField} from "@ultimate-crm/ui";
import type {AppointmentWindow} from "@ultimate-crm/client/cloudflare";
import {field} from "./api";

// Browser proposes explicit offsets; the Rust owner verifies the civil
// timestamp against the bundled IANA timezone data at every write.
function civilText(format: Intl.DateTimeFormat, at:number):string {
  const values=new Map(format.formatToParts(new Date(at)).map(p=>[p.type,p.value]));
  return [values.get("year"),values.get("month"),values.get("day")].join("-")+"T"+
    [values.get("hour"),values.get("minute"),values.get("second")].join(":");
}
function normalized(raw:string) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(raw)?raw+":00":raw;
}
export function localOffsets(zone:string,raw:string):number[] {
  const civil=normalized(raw);
  if(!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(civil))return [];
  const wall=Date.parse(civil+"Z");
  if(!Number.isFinite(wall))return [];
  try {
    const format=new Intl.DateTimeFormat("en-CA",{timeZone:zone,year:"numeric",month:"2-digit",day:"2-digit",
      hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
    const offsets=new Set<number>();
    for(let delta=-36;delta<=36;delta+=3){
      const probe=wall+delta*3_600_000;
      const offset=(Date.parse(civilText(format,probe)+"Z")-probe)/1000;
      if(Number.isInteger(offset)&&civilText(format,wall-offset*1000)===civil)offsets.add(offset);
    }
    return [...offsets].sort((a,b)=>b-a);
  }catch{return [];}
}
function offsetLabel(offset:number){
  const absolute=Math.abs(offset);
  return "UTC"+(offset>=0?"+":"-")+String(Math.floor(absolute/3600)).padStart(2,"0")+":"+
    String(Math.floor(absolute/60)%60).padStart(2,"0")+(absolute%60?":"+String(absolute%60).padStart(2,"0"):"");
}
function Offset({label,name,options,choice,setChoice}:{label:string;name:string;options:number[];choice:string;setChoice:(s:string)=>void}) {
  const value=options.length===1?String(options[0]):options.some(v=>String(v)===choice)?choice:"";
  return <div><SelectField label={label} name={name} value={value} required onChange={e=>setChoice(e.target.value)}>
    <option value="">Выберите смещение</option>{options.map((v,i)=><option key={v} value={v}>{offsetLabel(v)}{options.length>1?(i===0?" — первый момент":" — второй момент"):""}</option>)}
  </SelectField>{!options.length&&<p>Укажите существующее местное время и корректную зону IANA.</p>}
    {options.length>1&&<p>Повторяющийся местный час: явно выберите один момент.</p>}</div>;
}
export function WindowFields({prefix,initial}:{prefix:string;initial?:AppointmentWindow|undefined}) {
  const [zone,setZone]=useState(initial?.timezone??Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [start,setStart]=useState(initial?.localStart?.civil??"");
  const [end,setEnd]=useState(initial?.localEnd?.civil??"");
  const [startOffset,setStartOffset]=useState(initial?.localStart?.offsetSeconds===undefined?"":String(initial.localStart.offsetSeconds));
  const [endOffset,setEndOffset]=useState(initial?.localEnd?.offsetSeconds===undefined?"":String(initial.localEnd.offsetSeconds));
  const starts=useMemo(()=>localOffsets(zone,start),[zone,start]);const ends=useMemo(()=>localOffsets(zone,end),[zone,end]);
  return <FormGrid>
    <TextField label="Часовой пояс IANA" name={prefix+"zone"} value={zone} required maxLength={100} onChange={e=>{setZone(e.target.value);setStartOffset("");setEndOffset("");}}/>
    <TextField label="Начало, местное время" name={prefix+"start"} type="datetime-local" step="1" value={start} required onChange={e=>{setStart(e.target.value);setStartOffset("");}}/>
    <Offset label="Смещение начала" name={prefix+"startOffset"} options={starts} choice={startOffset} setChoice={setStartOffset}/>
    <TextField label="Конец, местное время" name={prefix+"end"} type="datetime-local" step="1" value={end} required onChange={e=>{setEnd(e.target.value);setEndOffset("");}}/>
    <Offset label="Смещение конца" name={prefix+"endOffset"} options={ends} choice={endOffset} setChoice={setEndOffset}/>
  </FormGrid>;
}
export function readWindow(data:FormData,prefix:string) {
  const timezone=field(data,prefix+"zone");
  const start=normalized(field(data,prefix+"start")),end=normalized(field(data,prefix+"end"));
  const startRaw=field(data,prefix+"startOffset"),endRaw=field(data,prefix+"endOffset");
  const a=Number(startRaw),b=Number(endRaw);
  if(!startRaw||!endRaw||!localOffsets(timezone,start).includes(a)||!localOffsets(timezone,end).includes(b))throw Error("Выберите корректное местное время и смещение");
  return {timezone,localStart:{civil:start,offsetSeconds:a},localEnd:{civil:end,offsetSeconds:b}};
}
