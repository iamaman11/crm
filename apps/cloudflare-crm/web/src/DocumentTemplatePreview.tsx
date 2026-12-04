import type {CSSProperties} from "react";

// Only a synthetic sample. Nothing is written and no real customer is selected.
export function DocumentTemplatePreview({title,kindTitle,name,address,registration,payment,intro,footer,logo,accent,compact}:{
  title:string;kindTitle:string;name:string;address:string;registration:string;payment:string;
  intro:string;footer:string;logo:string;accent:string;compact:boolean;
}){
  const heading:CSSProperties={color:"#"+(accent||"222222"),margin:"0 0 8px"};
  const cell:CSSProperties={border:"1px solid #bbb",padding:compact?4:8,textAlign:"left"};
  return <section aria-label="Образец оформления документа" style={{background:"#fff",color:"#222",border:"1px solid #bbb",padding:24,maxWidth:900,fontSize:compact?12:14,overflowWrap:"anywhere"}}>
    <p>ОБРАЗЕЦ — не является выпущенным документом</p>
    {logo&&<img alt="Логотип в образце" src={"data:image/png;base64,"+logo} style={{maxWidth:180,maxHeight:90,objectFit:"contain"}}/>}
    <h3 style={{...heading,fontSize:compact?20:24}}>{kindTitle}</h3>
    <p>{title||"Название шаблона"} · Черновик</p>
    <h4 style={heading}>Поставщик</h4>
    <p style={{whiteSpace:"pre-wrap"}}>{[name||"Наименование поставщика",address,registration,payment].join("\n")}</p>
    <h4 style={heading}>Покупатель</h4>
    <p>Учебный покупатель · условные реквизиты</p>
    <p style={{whiteSpace:"pre-wrap"}}>{intro}</p>
    <div style={{overflowX:"auto"}}><table style={{width:"100%",borderCollapse:"collapse"}}>
      <thead><tr>{["Наименование","Количество","Цена","Скидка","Начисления","Итого"].map(label=><th key={label} style={cell}>{label}</th>)}</tr></thead>
      <tbody><tr>{["Пример услуги","1","100.00","0.00","0.00","100.00"].map((value,i)=><td key={i} style={cell}>{value}</td>)}</tr></tbody>
    </table></div>
    <h4 style={heading}>Итого: 100.00 PLN (образец)</h4>
    <p style={{whiteSpace:"pre-wrap"}}>{footer}</p>
  </section>;
}
