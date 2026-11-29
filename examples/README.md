# How Cellar works, drawn

[Home](../README.md) · [Benchmarks](../docs/benchmarks.md)

What each part does, shown as the threads see it. The examples run from the repository root with Node.js 22 or later.

| Example | What it shows | Run |
| --- | --- | --- |
| Calls and shared samples | A worker called through a channel, against `postMessage` | `node examples/call-a-worker.mjs` |
| Memory and GC | Time, memory and garbage collection of the same calls | `node examples/memory.mjs` |
| Events | Many small events to a busy worker, and round trips to an idle one | `node examples/ring.mjs` |
| Batches | Sending data in batches: `postMessage`, a ring copy, a ring write in place | `node examples/batches.mjs` |

## Bell

A thread sleeps until a shared number changes. The other thread wakes it only if someone is actually asleep.

```mermaid
sequenceDiagram
    participant A as Waiting thread
    participant W as Shared number
    participant B as Other thread
    A->>W: Look at the number
    A->>W: Say "I am waiting", look again
    A->>W: Sleep if it has not changed
    B->>W: Change the number
    B->>W: Someone waits, so wake them
    W-->>A: Wake up
    A->>W: Say "no longer waiting"
```

[Bell and its spin before sleeping](../docs/bell.md).

## Channel

One thread asks, another answers. The request and the answer are written straight into shared memory.

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    C->>C: Write the request into slot n
    C->>S: "Slot n has a question"
    S->>S: Read it, write the answer into slot n
    S->>C: "Slot n has an answer"
    C->>C: Read the answer, free the slot
```

[Channel](../docs/channel.md).

## Link

Two threads call each other. A thread waiting for an answer still answers what the other side asks meanwhile, so neither gets stuck waiting on the other.

```mermaid
sequenceDiagram
    participant A as Thread A
    participant B as Thread B
    A->>B: get("settings")
    Note over A: waits, but keeps answering
    B->>A: size("settings")? (needs A first)
    A-->>B: 4096
    B-->>A: { settings, 4096 }
```

Underneath there is one ring each way, and each thread sleeps on its own doorbell. [Link](../docs/link.md).

## Ring

A stream of records from one writer to one reader. The writer never overwrites what the reader has not read yet. When the ring is full, the writer waits, and the reader wakes it only when it is actually waiting for room.

```mermaid
flowchart LR
    W[Writer] -->|reserve, build in place, commit| R[(Shared ring)]
    R -->|read| D[Reader]
    R -.->|"new record" doorbell| D
    D -->|release| R
    R -.->|"room again" doorbell, only while the writer waits| W
```

`write` copies a record in; `reserve` lets the writer build it right in the ring. [Ring](../docs/ring.md).

## Doorbell

One doorbell for several sources of work, so a thread can wait for all of them at once and miss nothing.

```mermaid
sequenceDiagram
    participant R as Reader
    participant D as Doorbell
    participant W as Writer
    R->>D: Remember the doorbell's count
    R->>R: Take everything from every source
    W->>D: New record, ring
    R->>D: Sleep unless the count moved
    D-->>R: It moved, so do not sleep
    R->>R: Take everything again
```

[Doorbell](../docs/bell.md#doorbell).

## Journal

Logs and traces. The writer never waits: when the journal is full, the oldest records are overwritten. Each reader keeps its own place and gets a checked copy of each record.

```mermaid
flowchart LR
    W[Writer] -->|append| J[(Journal, fixed size)]
    J -->|checked copy| A[Reader A]
    J -->|checked copy| B[Reader B]
    J -->|checked copy| C[Reader C]
```

A slow reader may miss old records: reading one that was overwritten simply returns nothing. [Journal](../docs/journal.md).

## Table

Numbers one thread writes and any thread reads at any time, without asking the writer: counters, one row per worker, the last frames' times.

```mermaid
flowchart LR
    W[Writer] -->|add, set| T[(Table rows)]
    T -->|read any time| A[Reader A]
    T -->|read any time| B[Reader B]
```

A table can also hold slots that any thread takes and gives back. [Table](../docs/table.md).

## Cache

Data by name, shared by all threads and read in place, without copies. One thread, the keeper, decides where data goes and what is moved to disk when memory runs short.

```mermaid
flowchart LR
    K[Keeper] -->|place data, index it| S[(Shared memory)]
    S -->|read in place| A[Reader A]
    S -->|read in place| B[Reader B]
    A -.->|"I need room"| K
    B -.->|"I need room"| K
    K <-->|data not used lately| P[(Disk)]
```

A reader in another thread asks the keeper over a channel or a link ([remote keeper](../docs/remote.md)). [Cache](../docs/cache.md).

## Account

One memory budget for everything: the cache, a WebAssembly memory, compiled code. Any thread takes from it and gives back, without asking anyone. When something new does not fit, data the cache has not used lately goes first.

```mermaid
flowchart LR
    C[Cache] -->|take, give back| B[(One budget)]
    G[WebAssembly memory] -->|take, give back| B
    X[Compiled code] -->|take, give back| B
    B -.->|"does not fit": free old cache data| C
```

[Account](../docs/account.md).
