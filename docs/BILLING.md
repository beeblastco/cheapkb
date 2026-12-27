# Billing and usage

## Plans

The deployer defines the default plan and its monthly price and usage allowance in `sst.config.ts`. The shipped default is Basic: free, with a $1.00 monthly allowance. New accounts receive that plan. CheapKB stores plan pricing but does not collect payments.

CheapKB tracks these costs:

| Usage             | Calculation                                                      |
| ----------------- | ---------------------------------------------------------------- |
| Query service     | `$0.000005` per search request, plus `$0.0000004` per result     |
| Upload service    | `$0.000002` per upload request                                   |
| Ingestion service | `$0.000005` per accepted document                                |
| Embedding model   | Input tokens ÷ 1,000,000 × `EMBEDDING_INPUT_PRICE_PER_1M_TOKENS` |
| Storage           | Stored source-file GiB × time × `$0.023` per GiB-month           |

Search filters by owner before ranking, so a user with few documents gets up to `topK` results and pays the per-result charge on each.

A text search a customer repeats soon after may reuse its embedding. It then uses no input tokens and pays only the query service charge.

The progress bar uses their combined cost in the current billing cycle:

```text
progress = spent / monthly allowance × 100
```

At `100%`, new billable activity pauses until the cycle resets or the account receives a larger allowance. Cycles start at midnight UTC on the account's creation day of the month, or on the month's last day when it is shorter.

## Storage

Storage is based on the original file bytes accepted by S3. Uploads add bytes, replacements and overwrites apply the size difference, and API or direct S3 deletions subtract bytes, including each document a folder delete removes. A folder delete, a delete of selected documents and an account reset subtract the bytes once the files are deleted, while the cleanup of older versions and derived data still runs. Moving documents between folders stores nothing new and is not charged. New uploads are refused once an account reaches `MAX_STORAGE_BYTES` (1 GiB by default). Uploads already in progress can take it past the cap, by at most 10 uploads of up to 50 MiB each. Re-posting an upload form to replace a file with a larger one is refused once the account would pass the cap. A first file that lands after its upload stops counting as processing is held to the same cap and marked failed if it would pass it. Each change records the cost accumulated at the previous size before applying the new size.

```text
storage cost = stored GiB × elapsed fraction of a 30-day month × $0.023
```

These values are CheapKB's usage accounting and do not represent the complete AWS bill.
