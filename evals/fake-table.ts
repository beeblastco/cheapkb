import {
  ConditionalCheckFailedException,
  TransactionCanceledException,
} from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

type Item = Record<string, unknown>;
type Input = Record<string, any>;

// Small pages and refused oversized batches, so code that skips paging or batching fails.
const PAGE = 20;
const BATCH_WRITE = 25;
const BATCH_GET = 100;

/** An in-memory DynamoDB for hidden tests: conditions, updates, paging and transactions. */
export class FakeTables {
  readonly rows = new Map<string, Item>();

  attach(mock: { send: { callsFake: (fake: any) => unknown } }): void {
    mock.send.callsFake(
      async (command: Parameters<DynamoDBDocumentClient["send"]>[0]) =>
        this.run(command.constructor.name, command.input as Input),
    );
  }

  list(table: string): Item[] {
    return [...this.rows.entries()]
      .filter(([key]) => key.startsWith(`${table}\0`))
      .map(([, item]) => item);
  }

  put(table: string, item: Item): void {
    this.rows.set(id(table, item), structuredClone(item));
  }

  private run(name: string, input: Input): unknown {
    if (name === "GetCommand") return this.get(input);
    if (name === "PutCommand") return this.write("Put", input);
    if (name === "DeleteCommand") return this.write("Delete", input);
    if (name === "UpdateCommand") return this.write("Update", input);
    if (name === "QueryCommand") return this.query(input);
    if (name === "BatchGetCommand") return this.batchGet(input);
    if (name === "BatchWriteCommand") return this.batchWrite(input);
    if (name === "TransactWriteCommand") return this.transact(input);
    if (name === "TransactGetCommand") {
      return {
        Responses: input.TransactItems.map((item: Input) => this.get(item.Get)),
      };
    }
    throw new Error(`fake table has no ${name}`);
  }

  private batchGet(input: Input): unknown {
    const responses: Record<string, Item[]> = {};
    for (const [table, request] of Object.entries<Input>(input.RequestItems)) {
      if (request.Keys.length > BATCH_GET) throw new Error("Too many keys");
      responses[table] = request.Keys.map((key: Item) =>
        this.rows.get(id(table, key)),
      ).filter(Boolean);
    }
    return { Responses: structuredClone(responses) };
  }

  private batchWrite(input: Input): unknown {
    const requests = Object.values<Input[]>(input.RequestItems).flat();
    if (requests.length === 0 || requests.length > BATCH_WRITE) {
      throw new Error(`BatchWriteItem got ${requests.length} requests`);
    }
    for (const [table, items] of Object.entries<Input[]>(input.RequestItems)) {
      for (const item of items) {
        if (item.PutRequest) this.put(table, item.PutRequest.Item);
        else this.rows.delete(id(table, item.DeleteRequest.Key));
      }
    }
    return { UnprocessedItems: {} };
  }

  private get(input: Input): unknown {
    const item = this.rows.get(id(input.TableName, input.Key));
    return item ? { Item: structuredClone(item) } : {};
  }

  private query(input: Input): unknown {
    const index = String(input.IndexName ?? "").toLowerCase();
    const sortKey = index ? `${index}sk` : "sk";
    const found = this.list(input.TableName)
      .filter((item) => holds(input.KeyConditionExpression, input, item))
      .sort((a: Item, b: Item) =>
        String(a[sortKey]) < String(b[sortKey]) ? -1 : 1,
      );
    if (input.ScanIndexForward === false) found.reverse();
    const start = input.ExclusiveStartKey
      ? found.findIndex(
          (item) =>
            item.pk === input.ExclusiveStartKey.pk &&
            item.sk === input.ExclusiveStartKey.sk,
        ) + 1
      : 0;
    const size = Math.min(input.Limit ?? PAGE, PAGE);
    const page = found.slice(start, start + size);
    const last = page.at(-1);
    const items = page.filter(
      (item) =>
        !input.FilterExpression || holds(input.FilterExpression, input, item),
    );
    return {
      Items: structuredClone(items),
      Count: items.length,
      ...(last && start + size < found.length
        ? { LastEvaluatedKey: { pk: last.pk, sk: last.sk } }
        : {}),
    };
  }

  private transact(input: Input): unknown {
    const before = new Map(this.rows);
    const reasons = input.TransactItems.map((item: Input) => {
      const [[kind, request]] = Object.entries<Input>(item);
      try {
        this.write(kind, request);
        return { Code: "None" };
      } catch (error) {
        if (!(error instanceof ConditionalCheckFailedException)) throw error;
        return { Code: "ConditionalCheckFailed" };
      }
    });
    if (reasons.some((reason: { Code: string }) => reason.Code !== "None")) {
      this.rows.clear();
      for (const [key, item] of before) this.rows.set(key, item);
      throw new TransactionCanceledException({
        $metadata: {},
        message: "Transaction cancelled",
        CancellationReasons: reasons,
      });
    }
    return {};
  }

  private write(kind: string, input: Input): unknown {
    const key = id(input.TableName, input.Key ?? input.Item);
    const old = this.rows.get(key);
    if (
      input.ConditionExpression &&
      !holds(input.ConditionExpression, input, old ?? {})
    ) {
      throw new ConditionalCheckFailedException({
        $metadata: {},
        message: "The conditional request failed",
      });
    }
    if (kind === "Put") this.rows.set(key, structuredClone(input.Item));
    if (kind === "Delete") this.rows.delete(key);
    if (kind !== "Update") {
      return input.ReturnValues === "ALL_OLD" && old ? { Attributes: old } : {};
    }
    const next = structuredClone(old ?? input.Key) as Item;
    update(input.UpdateExpression, input, next);
    this.rows.set(key, next);
    if (input.ReturnValues === "ALL_OLD") return { Attributes: old };
    return input.ReturnValues ? { Attributes: structuredClone(next) } : {};
  }
}

function add(input: Input, item: Item, clause: string): void {
  const [path, value] = clause.trim().split(/\s+/);
  const amount = operand(value, input, item);
  assign(
    path,
    input,
    item,
    Number(operand(path, input, item) ?? 0) + Number(amount),
  );
}

function assign(path: string, input: Input, item: Item, value: unknown): void {
  const names = path
    .trim()
    .split(".")
    .map((name) => real(name, input));
  let target = item;
  for (const name of names.slice(0, -1)) target = target[name] as Item;
  if (value === undefined) delete target[names.at(-1)!];
  else target[names.at(-1)!] = structuredClone(value);
}

/** Evaluates a condition by turning it into JavaScript over the row's values. */
function holds(expression: string, input: Input, item: Item): boolean {
  const values: unknown[] = [];
  const keep = (value: unknown): string => `v[${values.push(value) - 1}]`;
  const path = String.raw`[#\w][\w.#]*`;
  const term = String.raw`(?::\w+|size\s*\(\s*${path}\s*\)|${path})`;
  const read = (name: string): unknown => operand(name, input, item);
  const compare = (left: unknown, sign: string, right: unknown): boolean => {
    if (sign === "=") return JSON.stringify(left) === JSON.stringify(right);
    if (sign === "<>") return JSON.stringify(left) !== JSON.stringify(right);
    if (left === undefined || typeof left !== typeof right) return false;
    const [a, b] = [left as number, right as number];
    return sign === "<"
      ? a < b
      : sign === "<="
        ? a <= b
        : sign === ">"
          ? a > b
          : a >= b;
  };
  const source = expression
    .replaceAll(
      new RegExp(
        String.raw`(${term})\s+BETWEEN\s+(${term})\s+AND\s+(${term})`,
        "gi",
      ),
      (_, a, low, high) =>
        keep(
          compare(read(a), ">=", read(low)) &&
            compare(read(a), "<=", read(high)),
        ),
    )
    .replaceAll(
      /(attribute_exists|attribute_not_exists)\s*\(\s*([^)]+?)\s*\)/g,
      (_, name, a) =>
        keep((read(a) !== undefined) === (name === "attribute_exists")),
    )
    .replaceAll(
      /(begins_with|contains)\s*\(\s*([^,]+?)\s*,\s*([^)]+?)\s*\)/g,
      (_, name, a, b) => {
        const [left, right] = [read(a), read(b)];
        return keep(
          name === "contains"
            ? ((left as string | undefined)?.includes(right as string) ?? false)
            : typeof left === "string" && left.startsWith(String(right)),
        );
      },
    )
    .replaceAll(
      new RegExp(String.raw`(${term})\s+IN\s*\(([^)]*)\)`, "gi"),
      (_, a, list: string) =>
        keep(list.split(",").some((b) => compare(read(a), "=", read(b)))),
    )
    .replaceAll(
      new RegExp(String.raw`(${term})\s*(<>|<=|>=|=|<|>)\s*(${term})`, "g"),
      (_, a, sign, b) => keep(compare(read(a), sign, read(b))),
    )
    .replaceAll(/\bAND\b/gi, "&&")
    .replaceAll(/\bOR\b/gi, "||")
    .replaceAll(/\bNOT\b/gi, "!");
  if (!/^[\s()&|!v[\]\d]*$/.test(source)) {
    throw new Error(`fake table cannot read: ${expression}`);
  }
  return Boolean(new Function("v", `return ${source}`)(values));
}

function id(table: string, key: Item): string {
  return `${table}\0${String(key.pk)}\0${String(key.sk)}`;
}

function operand(text: string, input: Input, item: Item): unknown {
  const name = text.trim();
  if (name.startsWith(":")) {
    if (!(name in (input.ExpressionAttributeValues ?? {}))) {
      throw new Error(`no value for ${name}`);
    }
    return input.ExpressionAttributeValues[name];
  }
  const size = /^size\s*\((.+)\)$/.exec(name);
  if (size)
    return (operand(size[1], input, item) as string | undefined)?.length;
  return name
    .split(".")
    .reduce<unknown>(
      (value, part) => (value as Item | undefined)?.[real(part, input)],
      item,
    );
}

function real(name: string, input: Input): string {
  return name.startsWith("#") ? input.ExpressionAttributeNames[name] : name;
}

function setValue(text: string, input: Input, item: Item): unknown {
  const math = /^(.+?)\s+([+-])\s+(.+)$/s.exec(text.trim());
  if (math) {
    const left = Number(setValue(math[1], input, item));
    const right = Number(setValue(math[3], input, item));
    return math[2] === "+" ? left + right : left - right;
  }
  const call = /^(if_not_exists|list_append)\s*\((.+),(.+)\)$/s.exec(
    text.trim(),
  );
  if (!call) return operand(text, input, item);
  const [first, second] = [call[2], call[3]].map((part) =>
    setValue(part, input, item),
  );
  return call[1] === "if_not_exists"
    ? (first ?? second)
    : [...(first as unknown[]), ...(second as unknown[])];
}

/** Splits on commas outside parentheses. */
function split(text: string): string[] {
  return text.split(/,(?![^(]*\))/);
}

function update(expression: string, input: Input, item: Item): void {
  const before = structuredClone(item);
  const parts = expression
    .trim()
    .split(/\b(SET|REMOVE|ADD|DELETE)\b\s+/)
    .slice(1);
  for (let index = 0; index < parts.length; index += 2) {
    for (const clause of split(parts[index + 1])) {
      if (parts[index] === "REMOVE") assign(clause, input, item, undefined);
      else if (parts[index] === "ADD") add(input, item, clause);
      else if (parts[index] === "SET") {
        const [path, value] = clause.split(/=(.*)/s);
        assign(path, input, item, setValue(value, input, before));
      } else throw new Error("fake table has no DELETE clause");
    }
  }
}
