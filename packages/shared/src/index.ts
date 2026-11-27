export type OrganizationRole = 'owner' | 'administrator' | 'developer' | 'member' | 'viewer';
export type DocumentStatus = 'draft' | 'preparing' | 'sent' | 'viewed' | 'partially_signed' | 'completed' | 'declined' | 'expired' | 'voided';
export interface OrganizationSummary { id: string; name: string; role: OrganizationRole }
