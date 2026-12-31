import {
  del,
  delMany,
  entries,
  get,
  set,
  setMany,
  // @ts-ignore TODO: port idb-keyval to Typescript with no implicit any
} from "../../third_party/idb-keyval.js";
import { Filestat } from "../filesystem";

export async function delStoredData(path: string) {
  del(path);
}

export async function getStoredData<T = Filestat>(path: string): Promise<T> {
  return get(path);
}

export async function setStoredData<T = Filestat>(path: string, storedData: T) {
  set(path, storedData);
}

// Data of `label` and of all paths inside it
export async function listStoredData<T = Filestat>(
  label: string
): Promise<[string, T][]> {
  const isInside = ([key]: [unknown, T]) =>
    typeof key === "string" && (key === label || key.startsWith(`${label}/`));
  return (await entries()).filter(isInside);
}

export async function updateStoredData<T = Filestat>(
  changed: [string, T][],
  deleted: string[]
) {
  if (changed.length > 0) setMany(changed);
  if (deleted.length > 0) delMany(deleted);
}
