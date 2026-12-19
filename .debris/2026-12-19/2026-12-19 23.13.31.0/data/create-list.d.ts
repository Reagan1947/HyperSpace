import { NodeApi } from "../interfaces/node-api";
import { TreeApi } from "../interfaces/tree-api";
export type ListResult<T> = {
    list: NodeApi<T>[];
    matchCount: number;
};
export declare function createList<T>(tree: TreeApi<T>): ListResult<T>;
