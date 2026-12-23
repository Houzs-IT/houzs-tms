import { DOS_PER_CALL, type ErpClient } from '../erp/client';
import { wholeSoNumber } from '../erp/so-number';

/**
 * The postage DOs of the SO whose whole number was typed in the search box, so a parcel is also found by an SO that is not on its DO's header.
 * `answered` is false when the ERP should have been asked and gave nothing.
 */
export async function doIdsOfSearchedSo(erp: ErpClient | null, search: string): Promise<{ doIds: string[]; answered: boolean }> {
  const soNumber = wholeSoNumber(search);
  if (soNumber === null) return { doIds: [], answered: true };
  const answer = await erp?.postageDoIdsOfSo(soNumber);
  return answer?.ok === true ? { doIds: answer.value, answered: true } : { doIds: [], answered: false };
}

/** Every SO of each DO, by DO id. A DO the ERP gave no answer for is not in the map. */
export async function soNumbersByDo(erp: ErpClient | null, doIds: string[]): Promise<Map<string, string[]>> {
  if (erp === null) return new Map();
  const calls = Array.from({ length: Math.ceil(doIds.length / DOS_PER_CALL) }, (_unused, index) => erp.soNumbersOfDos(doIds.slice(index * DOS_PER_CALL, (index + 1) * DOS_PER_CALL)));
  const answers = await Promise.all(calls);
  return new Map(answers.flatMap((answer) => (answer.ok ? [...answer.value] : [])));
}
