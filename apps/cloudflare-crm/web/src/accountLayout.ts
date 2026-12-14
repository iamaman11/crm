import {AccountSectionKind} from "@ultimate-crm/client/cloudflare";

export type SectionLayout={kind:AccountSectionKind;collapseWhenEmpty:boolean};
const standard:readonly SectionLayout[]=[
  {kind:AccountSectionKind.RELATIONS,collapseWhenEmpty:false},
  {kind:AccountSectionKind.WORK,collapseWhenEmpty:false},
  {kind:AccountSectionKind.COMMERCIAL,collapseWhenEmpty:false},
  {kind:AccountSectionKind.TIMELINE,collapseWhenEmpty:false}
];
export const accountSections=(configured:readonly SectionLayout[]):SectionLayout[]=>[...(configured.length?configured:standard)];
export const canCollapseSection=(kind:AccountSectionKind)=>kind===AccountSectionKind.RELATIONS||kind===AccountSectionKind.WORK;
export function accountSectionId(kind:AccountSectionKind):string {
  switch(kind){
    case AccountSectionKind.RELATIONS:return "relations";
    case AccountSectionKind.WORK:return "work";
    case AccountSectionKind.COMMERCIAL:return "commercial";
    case AccountSectionKind.TIMELINE:return "timeline";
    default:throw new Error("ACCESS_ACCOUNT_SECTION_LAYOUT_INVALID");
  }
}
export function accountSectionLabel(kind:AccountSectionKind):string {
  switch(kind){
    case AccountSectionKind.RELATIONS:return "Контакты и связи";
    case AccountSectionKind.WORK:return "Сделки и задачи";
    case AccountSectionKind.COMMERCIAL:return "Коммерческие данные";
    case AccountSectionKind.TIMELINE:return "История взаимодействий";
    default:return "Неизвестный раздел";
  }
}
export const describeSections=(configured:readonly SectionLayout[])=>accountSections(configured).map(section=>accountSectionLabel(section.kind)+(section.collapseWhenEmpty?" (свернуть пустой)":"")).join(" → ");
export const sameSections=(a:readonly SectionLayout[],b:readonly SectionLayout[])=>a.length===b.length&&a.every((section,i)=>section.kind===b[i]?.kind&&section.collapseWhenEmpty===b[i]?.collapseWhenEmpty);
