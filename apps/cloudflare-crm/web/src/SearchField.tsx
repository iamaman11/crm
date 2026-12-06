import {useEffect,useState} from "react";
import {Button,TextField} from "@ultimate-crm/ui";
import {isDiscoveryQuery} from "./routes";

export function SearchField({label,onSearch,submitted="",searchLabel="Найти",resetLabel="Сбросить поиск",caseHint="Поиск учитывает регистр букв.",globalQuery=false}:{
  label:string;onSearch:(value:string)=>void;submitted?:string;
  searchLabel?:string;resetLabel?:string;caseHint?:string;globalQuery?:boolean;
}) {
  const [value,setValue]=useState(submitted);
  useEffect(()=>setValue(submitted),[submitted]);
  const valid=!globalQuery||isDiscoveryQuery(value);
  return <div>
    <TextField type="search" label={label} value={value} maxLength={globalQuery?400:200}
      placeholder="Фрагмент имени или ID"
      onChange={event=>setValue(event.target.value)}
      onKeyDown={event=>{if(event.key==="Enter"){
        event.preventDefault();event.stopPropagation();if(valid)onSearch(value);
      }}}/>
    <small>{caseHint}</small>{" "}
    {!valid&&<p role="alert">Запрос должен содержать не более 200 символов без управляющих символов.</p>}
    <Button variant="secondary" disabled={!valid} onClick={()=>onSearch(value)}>{searchLabel}</Button>{" "}
    <Button variant="secondary" onClick={()=>{setValue("");onSearch("");}}>{resetLabel}</Button>
  </div>;
}
