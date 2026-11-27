import { describe, expect, it } from 'vitest';
import { buildSignerFieldValues, findMissingRequiredSigningField } from '../supabase/functions/_shared/signing-fields';

const fields=[
  {id:'signature',type:'signature' as const,required:true},
  {id:'initials',type:'initials' as const,required:true},
  {id:'accept',type:'checkbox' as const,required:true,label:'Accept terms'},
  {id:'optional',type:'checkbox' as const,required:false},
  {id:'date',type:'date' as const,required:true},
  {id:'note',type:'text' as const,required:false},
];

describe('signing field answers',()=>{
  it('requires a required checkbox to be explicitly checked',()=>{
    expect(findMissingRequiredSigningField(fields,{initials:'JD',accept:'false',date:'2026-11-25'})).toMatchObject({id:'accept',label:'Accept terms'});
    expect(findMissingRequiredSigningField(fields,{initials:'JD',accept:'true',date:'2026-11-25'})).toBeNull();
  });

  it('does not require optional checkboxes or signature images as ordinary field values',()=>{
    expect(findMissingRequiredSigningField(fields,{initials:'JD',accept:'true',date:'2026-11-25'})).toBeNull();
  });

  it('defaults untouched checkboxes to false and dates to the supplied signing date',()=>{
    expect(buildSignerFieldValues(fields,{initials:'JD',note:'  delivery instructions  '},'2026-11-25')).toEqual([
      {field_id:'initials',value:'JD'},
      {field_id:'accept',value:'false'},
      {field_id:'optional',value:'false'},
      {field_id:'date',value:'2026-11-25'},
      {field_id:'note',value:'  delivery instructions  '},
    ]);
  });

  it('rejects blank required text and date answers after trimming',()=>{
    expect(findMissingRequiredSigningField(fields,{initials:'JD',accept:'true',date:'   '})).toMatchObject({id:'date'});
  });

  it('requires signer-entered initials when the initials field is required',()=>{
    expect(findMissingRequiredSigningField(fields,{accept:'true',date:'2026-11-25'})).toMatchObject({id:'initials'});
    expect(findMissingRequiredSigningField(fields,{initials:'JD',accept:'true',date:'2026-11-25'})).toBeNull();
  });
});
