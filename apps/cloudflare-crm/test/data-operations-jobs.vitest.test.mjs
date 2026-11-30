import assert from "node:assert/strict";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {MemberRole} from "@ultimate-crm/client/cloudflare";
import {test,vi} from "vitest";

const accessRole=vi.hoisted(()=>({value:0}));
vi.mock("../web/src/hooks",async importOriginal=>{
  const actual=await importOriginal();
  return {...actual,useQuery:()=>({data:{role:accessRole.value,active:true},busy:false,error:undefined})};
});

test("DataScreen projects durable import and export jobs for an administrator",async()=>{
  accessRole.value=MemberRole.ADMIN;
  vi.stubGlobal("window",{
    location:{origin:"https://crm.test",hash:"",pathname:"/",search:"",href:"https://crm.test/"},
    history:{state:null,pushState(){},replaceState(){},back(){}},
    navigation:undefined,scrollY:0,addEventListener(){},removeEventListener(){},
  });
  try{
    const {DataScreen}=await import("../web/src/DataScreen.tsx");
    const markup=renderToStaticMarkup(React.createElement(DataScreen));
    assert.match(markup,/Пакетные задания CSV/);
    assert.match(markup,/Загрузить файл и создать задание импорта/);
    assert.match(markup,/Создать пакетный экспорт участников/);
    assert.match(markup,/Импорт/);
    assert.match(markup,/Экспорт/);
    assert.match(markup,/React не разбирает CSV/);
  }finally{
    vi.unstubAllGlobals();
  }
});

test("DataScreen does not render import or export controls for a Viewer",async()=>{
  accessRole.value=MemberRole.VIEWER;
  vi.stubGlobal("window",{
    location:{origin:"https://crm.test",hash:"",pathname:"/",search:"",href:"https://crm.test/"},
    history:{state:null,pushState(){},replaceState(){},back(){}},
    navigation:undefined,scrollY:0,addEventListener(){},removeEventListener(){},
  });
  try{
    const {DataScreen}=await import("../web/src/DataScreen.tsx");
    const markup=renderToStaticMarkup(React.createElement(DataScreen));
    assert.match(markup,/Раздел доступен только администратору/);
    assert.doesNotMatch(markup,/Пакетные задания CSV|Загрузить файл и создать задание импорта|Создать пакетный экспорт участников|Скачать CSV/);
  }finally{
    vi.unstubAllGlobals();
  }
});
