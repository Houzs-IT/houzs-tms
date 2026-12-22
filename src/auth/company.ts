/** A company in the pass (D9). */
export interface PassCompany {
  id: number;
  code: string;
}

export enum CompanyRefusal {
  NOT_YOURS = 'not_yours',
  PICK_ONE = 'pick_one',
}

export type CompanyVerdict = { ok: true; companyId: number } | { ok: false; reason: CompanyRefusal };

export interface CompanyRequest {
  companies: readonly PassCompany[];
  companyIdOrCode: string;
  erpSiteHost: string;
}

function siteDefaultCode(erpSiteHost: string): string {
  return erpSiteHost.includes('2990') ? '2990' : 'HOUZS';
}

function findByCode(companies: readonly PassCompany[], code: string): PassCompany | undefined {
  return companies.find((company) => company.code.toLowerCase() === code.toLowerCase());
}

/** D9: the company a request acts for. `companyIdOrCode` and `erpSiteHost` are empty when not sent. A named company must be the person's own. With none named: their only company, else the ERP site's default, else ask. */
export function resolveCompany({ companies, companyIdOrCode, erpSiteHost }: CompanyRequest): CompanyVerdict {
  const named = companyIdOrCode.trim();
  if (named !== '') {
    const company = companies.find(({ id }) => String(id) === named) ?? findByCode(companies, named);
    return company ? { ok: true, companyId: company.id } : { ok: false, reason: CompanyRefusal.NOT_YOURS };
  }
  const [first, second] = companies;
  if (first === undefined) return { ok: false, reason: CompanyRefusal.NOT_YOURS };
  if (second === undefined) return { ok: true, companyId: first.id };
  const siteDefault = findByCode(companies, siteDefaultCode(erpSiteHost));
  return siteDefault ? { ok: true, companyId: siteDefault.id } : { ok: false, reason: CompanyRefusal.PICK_ONE };
}
