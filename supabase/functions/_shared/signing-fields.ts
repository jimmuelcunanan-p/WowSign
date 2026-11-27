export type SigningFieldAnswerTarget = {
  id: string;
  type: 'signature' | 'initials' | 'date' | 'text' | 'checkbox';
  required: boolean;
  label?: string;
};

export type SigningFieldAnswer = { field_id: string; value: string };

export function findMissingRequiredSigningField(
  fields: SigningFieldAnswerTarget[],
  values: Record<string, string>,
): SigningFieldAnswerTarget | null {
  return fields.find(field => {
    if (!field.required || field.type === 'signature') return false;
    const value = values[field.id] ?? '';
    return field.type === 'checkbox' ? value !== 'true' : !value.trim();
  }) ?? null;
}

export function buildSignerFieldValues(
  fields: SigningFieldAnswerTarget[],
  values: Record<string, string>,
  dateValue: string,
): SigningFieldAnswer[] {
  return fields
    .filter(field => field.type !== 'signature')
    .map(field => ({
      field_id: field.id,
      value: values[field.id] ?? (field.type === 'date' ? dateValue : field.type === 'checkbox' ? 'false' : ''),
    }));
}
