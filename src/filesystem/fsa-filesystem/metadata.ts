// @ts-ignore TODO: port idb-keyval to Typescript with no implicit any
import { del, get, set, keys } from "../../third_party/idb-keyval.js";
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

export async function listStoredKeys(): Promise<string[]> {
  return keys();
}
