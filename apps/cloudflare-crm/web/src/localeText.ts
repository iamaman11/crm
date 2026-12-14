import {inputDate,type Calendar} from "./calendarInput";

// Presentation only. Published date settings override browser date defaults;
// numeric presentation follows the browser. Explicit parameters override both.
export const workspaceDisplayTimezones=["","UTC","Europe/Warsaw","Europe/Minsk","Europe/London","America/New_York","America/Los_Angeles","Asia/Dubai","Asia/Singapore"] as const;
let workspaceFormatLocale="ru-RU";
let workspaceDisplayTimezone="";
let workspaceLocalePublished=false;
export function setWorkspaceDisplayTimezone(zone:string) {
  workspaceDisplayTimezone=workspaceDisplayTimezones.some(value=>value===zone)?zone:"";
}
export function setWorkspaceFormatLocale(locale:string,published=true) {
  workspaceLocalePublished=published;
  workspaceFormatLocale=["ru-RU","en-GB","pl-PL"].includes(locale)?locale:"ru-RU";
}
function dateLocale(locale?:string):string|undefined {
  return locale??(workspaceLocalePublished?workspaceFormatLocale:undefined);
}
export function dateMillisText(value:number,timeZone?:string):string {
  const zone=timeZone??workspaceDisplayTimezone;
  return new Date(value).toLocaleString(dateLocale(),zone?{timeZone:zone}:undefined);
}
export function dateText(value:{seconds:bigint;nanos:number}|undefined,locale?:string,timeZone?:string):string {
  if(!value)return "—";
  return new Date(Number(value.seconds)*1000+Math.floor(value.nanos/1000000))
    .toLocaleString(dateLocale(locale),
      (timeZone??workspaceDisplayTimezone)?{timeZone:timeZone??workspaceDisplayTimezone}:undefined);
}

// Civil dates are not instants: use UTC only to format the calendar fields,
// regardless of the browser's time zone. The original owner validates dates.
export function calendarDateText(value:Calendar,locale?:string):string {
  return new Date(inputDate(value)+"T00:00:00Z").toLocaleDateString(dateLocale(locale),{timeZone:"UTC",calendar:"gregory"});
}

export function numberText(value:bigint|number,locale?:string):string {
  return new Intl.NumberFormat(locale).format(value);
}

// Exact decimal text, not an IEEE-754 monetary value. The original owner
// supplies the scale (including scales beyond Intl's fraction-digit limit).
// Keep amounts ungrouped and the ISO currency code explicit, so long amounts
// and copied precision remain readable. Intl supplies digits, sign and decimal.
export function exactDecimalText(canonical:string,locale?:string):string {
  const match=/^(-?)([0-9]+)(?:\.([0-9]+))?$/.exec(canonical);
  if(!match||match[2]===undefined)throw Error("Некорректное десятичное значение");
  const integer=new Intl.NumberFormat(locale,{useGrouping:false});
  const whole=BigInt(match[2]),negative=match[1]==="-",fraction=match[3];
  const parts=integer.formatToParts(negative?(whole===0n?-0:-whole):whole);
  if(fraction===undefined)return parts.map(part=>part.value).join("");
  const separator=integer.formatToParts(1.1).find(part=>part.type==="decimal")?.value;
  if(separator===undefined)throw Error("Десятичный разделитель недоступен");
  const digits=Array.from({length:10},(_,i)=>integer.format(i));
  const tail=separator+Array.from(fraction,digit=>digits[Number(digit)]).join("");
  return parts.map(part=>part.type==="integer"?part.value+tail:part.value).join("");
}
