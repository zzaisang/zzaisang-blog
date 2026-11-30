---
title: "PostgreSQL 복제 슬롯과 WAL 누적"
description: "CDC 용 논리 복제 슬롯이 WAL 을 붙잡아 DB 저장 공간을 잠식하는 원리와 확인·정리 방법을 정리합니다."
pubDate: "2026-11-30T09:40:53+09:00"
category: "Database"
tags: ["postgresql", "replication-slot", "wal", "debezium", "cdc", "aurora"]
---
[소량 이벤트에서 메시지 브로커를 걷어내던](../remove-kafka-for-low-volume-events/) 중 운영 DB 지표에서 이상한 추세를 봤다. 트랜잭션 로그가 차지한 공간이 수 GiB 였고, 매일 조금씩 늘고 있었다. 원인은 CDC 용 복제 슬롯이었다.

이 글은 복제 슬롯이 왜 WAL 을 붙잡는지, 어떻게 확인하고 정리하는지를 정리한다. 예시는 Aurora PostgreSQL 과 Debezium 기준이고, 일반 PostgreSQL 에서 다른 점은 따로 적는다.

## 문제 상황

Debezium 같은 CDC 도구는 PostgreSQL 의 **논리 복제 슬롯**(logical replication slot)으로 변경을 읽는다. 슬롯은 "이 소비자가 어디까지 읽었는지"를 DB 에 기록한다. DB 는 소비자가 아직 확인하지 않은 WAL 을 지우지 않는다.

1. 소비자가 변경을 읽고, 처리한 위치를 슬롯에 알린다.
2. 슬롯의 `restart_lsn` 이 앞으로 간다. 그 앞의 WAL 은 지워도 된다.
3. 소비자가 멈추거나, 지워졌는데 슬롯만 남거나, 위치를 알리지 못하면 `restart_lsn` 이 멈춘다.
4. 현재 WAL 위치는 쓰기가 있을 때마다 계속 앞으로 간다.
5. 둘 사이의 WAL 이 전부 보존 대상이 되어, 저장 공간을 계속 차지한다.

![슬롯의 restart_lsn 은 멈춰 있고 현재 WAL 위치만 앞으로 가면서, 그 사이의 보존해야 하는 WAL 이 계속 커진다](./img-1.svg)

저장 공간이 차면 DB 쓰기 자체가 위험해진다. 슬롯은 소비자가 돌아올 때까지 기다리도록 만든 장치라서, 소비자가 영영 안 돌아와도 끝까지 기다린다.

## 방법 1. 슬롯 상태 확인

**다중 서버: 해당 없음(DB 단위).**

```sql
SELECT slot_name,
       plugin,
       slot_type,
       active,
       restart_lsn,
       confirmed_flush_lsn,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal
FROM pg_replication_slots;
```

- `active = false` 인데 `retained_wal` 이 크면, 소비자 없이 WAL 만 붙잡고 있는 슬롯이다.
- `active = true` 인데도 계속 커지면, 소비자가 연결은 됐지만 위치를 알리지 못하는 상태를 의심한다.

`pg_current_wal_lsn()` 은 primary 에서 실행한다. PostgreSQL 13 이상이면 `wal_status`, `safe_wal_size` 컬럼으로 슬롯이 아직 안전한지도 볼 수 있다.

두 번째 경우는 원인이 여러 가지다. 우리 경우도 커넥터 상태는 RUNNING 이었는데 슬롯이 진척되지 않았고, 원인은 끝까지 확정하지 못했다. Debezium 문서가 드는 대표적인 경우는 이렇다. 커넥터가 캡처하는 테이블에는 변경이 거의 없고, 같은 DB 의 다른 테이블에는 쓰기가 많은 경우다. 커넥터가 보낼 이벤트가 없으니 위치를 알릴 기회도 없고, 그동안 WAL 은 다른 테이블 때문에 계속 쌓인다. 인스턴스에 DB 가 여럿이고, 캡처하지 않는 다른 DB 에 쓰기가 몰리는 경우도 같다. WAL 은 인스턴스 전체가 공유하기 때문이다. 문서는 `heartbeat.interval.ms` 로 하트비트를 켜고, `heartbeat.action.query` 로 캡처 대상 쪽에 주기적인 변경을 만들어 위치를 진척시키라고 안내한다. 소량 이벤트만 흐르던 우리 구조와 맞아떨어지지만, 이것이 실제 원인이었는지는 검증하지 못했다.

## 방법 2. 모니터링 지표로 추세 보기

**다중 서버: 해당 없음.**

Aurora PostgreSQL 이라면 CloudWatch 에서 다음 지표를 같이 본다.

- `OldestReplicationSlotLag`: 가장 뒤처진 복제 대상의 WAL 지연 크기
- `ReplicationSlotDiskUsage`: 복제 슬롯 파일이 차지한 공간
- `TransactionLogsDiskUsage`: 트랜잭션 로그가 차지한 공간
- `FreeLocalStorage`: 인스턴스의 남은 로컬 저장 공간

한 시점의 값보다 **추세**가 중요하다. 매일 일정량씩 늘고 있다면 언젠가 반드시 찬다. 늘어나는 속도와 남은 공간으로 "언제 차는지"를 계산해 두면 정리 작업의 우선순위가 정해진다.

## 방법 3. 정리

**다중 서버: 해당 없음.**

소비자를 완전히 없앨 거라면, 커넥터를 지운 직후 슬롯과 publication 도 지운다.

```sql
SELECT pg_drop_replication_slot('debezium');
DROP PUBLICATION IF EXISTS dbz_publication;
```

`debezium`, `dbz_publication` 은 Debezium PostgreSQL 커넥터의 기본 이름이다. 커넥터 설정의 `slot.name`, `publication.name` 을 바꿨다면 그 이름을 쓴다.

활성 상태인 슬롯을 지우려 하면 오류가 난다. 커넥터(소비자)를 먼저 멈춰야 한다.

일반 PostgreSQL 13 이상이라면 `max_slot_wal_keep_size` 로 슬롯이 붙잡을 수 있는 WAL 상한을 정해 둘 수 있다. 기본값 -1 은 무제한이다. 상한을 넘으면 슬롯이 필요로 하는 WAL 도 지워질 수 있다. 그러면 슬롯은 `wal_status = 'lost'` 가 되어 더 쓸 수 없고, CDC 는 스냅샷부터 다시 맞춰야 한다. 저장 공간을 지키는 대신 소비자를 포기하는 설정이다.

## 실무에서는

- 커넥터를 pause 해서 검증하는 동안에도 WAL 은 쌓인다. pause 기간은 짧게 잡고, 지표를 같이 본다.
- 커넥터를 지우는 작업과 슬롯을 지우는 작업을 **한 체크리스트**에 묶는다. 따로 두면 슬롯만 남기 쉽다.
- CDC 를 도입할 때부터 슬롯 지연 알람을 걸어 둔다.

## 정리

| 확인 대상 | 방법 | 조치 |
|---|---|---|
| 어떤 슬롯이 WAL 을 붙잡나 | `pg_replication_slots` + `pg_wal_lsn_diff` | 소비자 없는 슬롯 식별 |
| 연결됐는데 진척이 없나 | `active`, `confirmed_flush_lsn` 추이 | 하트비트 설정 등 원인 조사 |
| 추세 | `OldestReplicationSlotLag`, `TransactionLogsDiskUsage` | 증가 추세면 알람 |
| 정리 | 소비자 중지 → `pg_drop_replication_slot` → publication 삭제 | 커넥터 삭제와 한 세트로 |

## 참고

- [PostgreSQL 문서 — pg_replication_slots](https://www.postgresql.org/docs/current/view-pg-replication-slots.html)
- [PostgreSQL 문서 — Replication Protocol(DROP_REPLICATION_SLOT)](https://www.postgresql.org/docs/current/protocol-replication.html)
- [PostgreSQL 문서 — Replication 설정](https://www.postgresql.org/docs/current/runtime-config-replication.html)
- [Debezium 문서 — PostgreSQL connector](https://debezium.io/documentation/reference/stable/connectors/postgresql.html)
- [AWS 문서 — Amazon Aurora CloudWatch 지표](https://docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/Aurora.AuroraMonitoring.Metrics.html)
