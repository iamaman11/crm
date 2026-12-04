// Presentation-only conversion of the exact authorized HTML snapshot.
// No source RPC, commercial calculations, arbitrary HTML execution or network fonts.
import pdfMake from "pdfmake/build/pdfmake";
import fonts from "pdfmake/build/vfs_fonts";
import type {Content,TableCell,TDocumentDefinitions} from "pdfmake/interfaces";

pdfMake.addVirtualFileSystem(fonts);

function cellText(cell:Element):string {
  return Array.from(cell.childNodes,node=>node.nodeName==="P"?"\n"+(node.textContent??""):(node.textContent??"")).join("").trim();
}

export function documentDefinition(html:string):TDocumentDefinitions {
  const snapshot=new DOMParser().parseFromString(html,"text/html");
  const styles=Array.from(snapshot.querySelectorAll("style"),style=>style.textContent??"").join("\n");
  const compact=styles.includes("body{font-size:12px}");
  const color=styles.match(/h1,h2\{color:#([0-9a-f]{6})\}/i)?.[1]??"222222";
  const content:Content[]=[];
  for(const node of Array.from(snapshot.body.children)){
    const value=node.textContent??"";
    switch(node.tagName){
      case "STYLE":break;
      case "H1":content.push({text:value,bold:true,fontSize:compact?16:18,color:"#"+color,margin:[0,0,0,7]});break;
      case "H2":content.push({text:value,bold:true,fontSize:compact?11:13,color:"#"+color,margin:[0,7,0,4]});break;
      case "P":content.push({text:value,margin:[0,0,0,5]});break;
      case "IMG":{
        const image=node.getAttribute("src")??"";
        if(!/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(image)||image.length>21870)
          throw Error("Неподдерживаемое изображение документа.");
        content.push({image,fit:[135,68],margin:[0,0,0,7]});break;
      }
      case "TABLE":{
        const body:TableCell[][]=Array.from(node.querySelectorAll("tr"),row=>
          Array.from(row.children,cell=>({text:cellText(cell),bold:cell.tagName==="TH",fontSize:compact?8:9})));
        if(!body.length||body.some(row=>row.length!==6))throw Error("Неподдерживаемая таблица документа.");
        content.push({table:{headerRows:1,widths:["*",49,65,57,65,65],body},layout:"lightHorizontalLines",margin:[0,4,0,7]});break;
      }
      default:throw Error("Неподдерживаемый элемент документа: "+node.tagName);
    }
  }
  if(!content.length)throw Error("Документ пуст.");
  return {pageSize:"A4",pageMargins:[45,45,45,45],defaultStyle:{font:"Roboto",fontSize:compact?9:10},content};
}

export async function downloadDocumentPdf(bytes:Uint8Array,sha256:string,filename:string):Promise<void>{
  const actual=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",Uint8Array.from(bytes))),n=>n.toString(16).padStart(2,"0")).join("");
  if(actual!==sha256)throw Error("Контрольная сумма оригинала не совпадает.");
  const html=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
  const definition=documentDefinition(html);
  await pdfMake.createPdf(definition).download(filename.replace(/\.html?$/i,"")+".pdf");
}
