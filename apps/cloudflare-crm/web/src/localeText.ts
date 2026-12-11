import {inputDate,type Calendar} from "./calendarInput";

// Locale affects presentation only. The native browser locale and timezone
// are authoritative for display; all input/wire/CSV values remain canonical.
export function dateText(value:{seconds:bigint;nanos:number}|undefined,locale?:string,timeZone?:string):string {
  if(!value)return "—";
  return new Date(Number(value.seconds)*1000+Math.floor(value.nanos/1000000))
    .toLocaleString(locale,timeZone?{timeZone}:undefined);
}

// Civil dates are not instants: use UTC only to format the calendar fields,
// regardless of the browser's time zone. The original owner validates dates.
export function calendarDateText(value:Calendar,locale?:string):string {
  return new Date(inputDate(value)+"T00:00:00Z").toLocaleDateString(locale,{timeZone:"UTC",calendar:"gregory"});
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
