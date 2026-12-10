---
title: "읽기 복제본 라우팅"
description: "Spring에서 readOnly 트랜잭션을 읽기 복제본으로 보내는 방법과 LazyConnectionDataSourceProxy가 필요한 이유, 복제 지연 대응을 정리합니다."
pubDate: "2026-12-10T14:49:24+09:00"
category: "Spring"
tags: ["spring", "read-replica", "datasource", "transaction", "postgresql", "replication-lag"]
---
조회 트래픽이 늘어 PostgreSQL 읽기 복제본을 붙였다. 그런데 `@Transactional(readOnly = true)` 를 달아도 쿼리가 여전히 primary 로 간다. 라우팅 코드는 맞아 보이는데 동작하지 않는다. 이 글은 Spring에서 **readOnly 트랜잭션을 복제본으로 보내는 방법**과, 흔히 빠뜨리는 **커넥션 획득 시점** 문제, 그리고 복제 지연 대응을 정리한다. 예시는 Spring Boot 3 + Spring Data JPA + HikariCP 기준이다.

## 문제 상황

```kotlin
class RoutingDataSource : AbstractRoutingDataSource() {
    override fun determineCurrentLookupKey(): Any =
        if (TransactionSynchronizationManager.isCurrentTransactionReadOnly()) "replica" else "primary"
}
```

- 이 `RoutingDataSource` 를 그대로 `DataSource` 빈으로 쓰면 readOnly 메서드도 primary 로 간다.
- 이유는 순서다. `JpaTransactionManager` 는 트랜잭션을 시작하면서(`doBegin`) **먼저 커넥션을 얻는다**.
- readOnly 플래그가 `TransactionSynchronizationManager` 에 올라가는 건 그 **뒤**다.
- 그래서 라우팅 시점에는 `isCurrentTransactionReadOnly()` 가 아직 `false` 다.

## 방법 1. LazyConnectionDataSourceProxy 로 감싸기

**다중 서버: 가능** (각 애플리케이션 인스턴스가 독립적으로 라우팅)

```kotlin
@Configuration
class DataSourceConfig {

    @Bean
    fun routingDataSource(
        @Qualifier("primaryDataSource") primary: DataSource,
        @Qualifier("replicaDataSource") replica: DataSource,
    ): DataSource = RoutingDataSource().apply {
        setTargetDataSources(mapOf("primary" to primary, "replica" to replica))
        setDefaultTargetDataSource(primary)
    }

    @Bean
    @Primary
    fun dataSource(routingDataSource: DataSource): DataSource =
        LazyConnectionDataSourceProxy(routingDataSource)
}
```

- `LazyConnectionDataSourceProxy` 는 커넥션 프록시만 먼저 돌려주고, **실제 커넥션은 첫 쿼리 때** 얻는다.
- 그때는 readOnly 플래그가 이미 올라가 있어서 라우팅이 맞게 된다.

![프록시가 커넥션 획득을 첫 쿼리로 늦춰, readOnly 플래그가 올라간 뒤 replica 로 라우팅된다](./img-1.svg)

- 장점: 기존 `AbstractRoutingDataSource` 코드를 그대로 쓴다. 쿼리 없는 트랜잭션은 커넥션을 아예 잡지 않는다.
- 단점: 빈 구성이 세 겹(primary/replica → routing → lazy)이라 처음 보는 사람이 흐름을 놓치기 쉽다.

## 방법 2. LazyConnectionDataSourceProxy 의 readOnlyDataSource 쓰기

**다중 서버: 가능**

Spring Framework 6.1.2 부터는 프록시가 읽기 전용 대상을 직접 받는다.

```kotlin
@Bean
@Primary
fun dataSource(
    @Qualifier("primaryDataSource") primary: DataSource,
    @Qualifier("replicaDataSource") replica: DataSource,
): DataSource = LazyConnectionDataSourceProxy(primary).apply {
    setReadOnlyDataSource(replica)
}
```

- 커넥션이 readOnly 로 설정되면 replica 에서 커넥션을 꺼낸다.
- 장점: `AbstractRoutingDataSource` 서브클래스가 필요 없다.
- 단점: 대상이 primary/replica 두 개로 고정이다. 복제본 여러 대 분산은 replica 쪽 풀이나 DB 엔드포인트가 맡아야 한다.

## 방법 3. 복제 지연(Replication Lag) 다루기

**다중 서버: 가능** (단, 아래 규칙을 모든 인스턴스가 지켜야 한다)

라우팅이 맞아도 복제본은 primary 보다 **조금 늦다**. 저장 직후 조회하면 방금 쓴 데이터가 안 보일 수 있다.

- **쓰기 직후 읽기는 같은 트랜잭션에서**: 쓰기 메서드 안의 조회는 readOnly 가 아니므로 primary 로 간다.
- **전파 주의**: 바깥이 쓰기 트랜잭션이면 안쪽 `readOnly = true` 메서드는 바깥 트랜잭션에 참여해 primary 를 쓴다. 이 규칙은 [트랜잭션 전파](../spring-transaction-propagation/)를 따른다.
- **방금 쓴 사용자만 primary**: 쓰기 후 짧은 시간 동안 그 사용자의 조회를 primary 로 보내는 방식도 있다. 구현은 복잡해진다.
- 복제본이 멈추거나 크게 밀리면 primary WAL 이 쌓일 수 있다. [복제 슬롯과 WAL](../postgres-replication-slot-wal/) 글과 같이 본다.

## 실무에서는

- 커넥션 풀은 primary/replica **각각** 잡힌다. 풀 크기 합이 DB `max_connections` 를 넘지 않는지 본다. 풀 고갈 증상은 [HikariCP 커넥션 풀 고갈](../hikaricp-pool-exhaustion/) 글과 같다.
- readOnly 를 "성능 최적화 힌트" 로만 쓰던 코드베이스라면, 복제본 연결 후 **의미가 바뀐다**. 쓰기 직후 조회가 readOnly 로 따로 분리돼 있지 않은지 먼저 찾는다.
- 라우팅 결과는 로그로 확인한다. 커넥션 풀 이름(`poolName`)을 primary/replica 로 다르게 두면 로그만 보고 구분된다.

## 정리

| 항목 | 방법 1. Routing + Lazy | 방법 2. readOnlyDataSource |
|---|---|---|
| 필요 코드 | 라우팅 클래스 + 프록시 | 프록시 설정만 |
| 대상 수 | 여러 개 가능 | primary/replica 두 개 |
| Spring 버전 | 제한 없음 | 6.1.2 이후 |
| 공통 전제 | 커넥션 획득을 첫 쿼리로 늦춘다 | 같음 |

- 핵심은 **커넥션을 언제 얻느냐**다. readOnly 플래그보다 먼저 커넥션을 얻으면 라우팅은 항상 primary 로 간다.
- 라우팅을 붙인 뒤에는 복제 지연 때문에 "쓰고 바로 읽는" 흐름을 다시 점검한다.
