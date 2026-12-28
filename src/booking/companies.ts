/** A company the TMS works for when nobody is signed in, by the ERP's id and code (D19). Every DO number of it starts with `doNumberStart`. */
export interface Company {
  id: number;
  code: string;
  doNumberStart: string;
}

/** Whose DO this is, by the start of its number. Null when no company has that start: the TMS never guesses. */
export const companyOfDo = (companies: Company[], doNumber: string): Company | null => companies.find(({ doNumberStart }) => doNumber.startsWith(doNumberStart)) ?? null;
