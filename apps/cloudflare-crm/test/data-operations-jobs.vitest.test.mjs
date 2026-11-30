import assert from "node:assert/strict";
import React from "react";
import {renderToStaticMarkup} from "react-dom/server";
import {test,vi} from "vitest";

test("DataScreen projects durable import and export jobs without browser-side CSV parsing",async()=>{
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
    assert.match(markup,/Проверить следующую пачку/);
    assert.match(markup,/Выполнить следующую пачку/);
    assert.match(markup,/Создать пакетный экспорт участников/);
    assert.match(markup,/Скачать неизменяемый файл/);
    assert.match(markup,/React не разбирает CSV/);
  }finally{
    vi.unstubAllGlobals();
  }
});
