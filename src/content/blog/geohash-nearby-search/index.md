---
title: "Geohash 주변 검색"
description: "위도·경도를 문자열 접두사로 바꾸는 Geohash의 원리와 Kotlin 구현, 주변 검색에서 생기는 경계 문제와 대응을 정리합니다."
pubDate: "2026-12-06T08:20:00+09:00"
category: "CS"
tags: ["geohash", "algorithm", "geospatial", "kotlin", "index"]
---
"내 주변 2km 안의 매장"을 찾는 기능은 흔하다. 모든 매장과 거리를 계산하면 정확하지만 데이터가 늘수록 느려진다. 이 글은 위도·경도를 **문자열 접두사**로 바꿔 일반 B-tree 인덱스로 후보를 좁히는 **Geohash**를 정리한다. 코드는 Kotlin 기준이다.

## 문제 상황

```sql
SELECT * FROM store
WHERE haversine(lat, lng, :myLat, :myLng) < 2000;
```

함수 결과로 거르니 인덱스를 못 탄다. 행이 백만 개면 백만 번 거리를 계산한다. `lat BETWEEN ... AND lng BETWEEN ...`으로 사각형을 먼저 자르면 낫지만, 일반 인덱스는 두 컬럼 중 **한쪽 범위만** 효율적으로 좁힌다.

필요한 것은 "가까운 점은 가까운 키를 갖는" 1차원 키다.

## 1. 원리: 반씩 나누고 비트를 섞는다

Geohash는 이진 탐색처럼 범위를 반으로 나눈다.

- 경도 [-180, 180]에서 점이 오른쪽 절반이면 1, 왼쪽이면 0.
- 위도 [-90, 90]도 같은 방식.
- 경도 비트와 위도 비트를 **번갈아** 이어 붙인다(경도가 먼저).
- 5비트씩 끊어 base32 문자(`0123456789bcdefghjkmnpqrstuvwxyz`)로 바꾼다.

결과는 `wydm9q` 같은 문자열이다. 한 글자 늘 때마다 칸이 32분의 1로 작아진다. 그래서 **접두사가 같으면 같은 칸 안에 있다.**

| 자릿수 | 셀 크기(가로 × 세로, 적도 기준) |
|---|---|
| 5 | 약 4.9km × 4.9km |
| 6 | 약 1.2km × 0.6km |
| 7 | 약 153m × 153m |

5글자는 25비트라 경도 13비트, 위도 12비트로 나뉜다. 그래서 자릿수가 홀수면 정사각형에 가깝고, 짝수면 가로가 세로의 두 배다. 위 표는 비트 수로 계산한 적도 기준 값이다. 경도 1도의 거리는 위도가 높을수록 줄어서, 서울(북위 37.6도)에서는 가로 폭이 약 80%로 좁아진다.

## 2. Kotlin 구현

```kotlin
object Geohash {
    private const val BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz"

    fun encode(lat: Double, lng: Double, precision: Int = 7): String {
        var latRange = -90.0 to 90.0
        var lngRange = -180.0 to 180.0
        val sb = StringBuilder()
        var isLng = true
        var bits = 0
        var ch = 0

        while (sb.length < precision) {
            if (isLng) {
                val mid = (lngRange.first + lngRange.second) / 2
                if (lng >= mid) { ch = ch shl 1 or 1; lngRange = mid to lngRange.second }
                else { ch = ch shl 1; lngRange = lngRange.first to mid }
            } else {
                val mid = (latRange.first + latRange.second) / 2
                if (lat >= mid) { ch = ch shl 1 or 1; latRange = mid to latRange.second }
                else { ch = ch shl 1; latRange = latRange.first to mid }
            }
            isLng = !isLng
            if (++bits == 5) {
                sb.append(BASE32[ch])
                bits = 0
                ch = 0
            }
        }
        return sb.toString()
    }
}
```

저장할 때 `geohash` 컬럼에 값을 넣고 일반 인덱스를 건다.

```sql
CREATE INDEX idx_store_geohash ON store (geohash text_pattern_ops);

SELECT * FROM store WHERE geohash LIKE 'wydm9q%';
```

`LIKE 'prefix%'`는 B-tree 범위 검색(`>= 'wydm9q' AND < 'wydm9r'`)으로 바뀐다. 이 결과를 **후보**로 받고, 실제 거리 계산은 후보에만 한다.

PostgreSQL에서는 인덱스 연산자 클래스를 확인해야 한다. 데이터베이스 콜레이션이 `C`가 아니면(예: `en_US.UTF-8`) 일반 인덱스로는 `LIKE` 접두사 검색이 인덱스를 타지 않는다. 로컬 PostgreSQL 15에서 20만 행으로 실행 계획을 보면, 일반 인덱스만 있을 때는 Seq Scan, `text_pattern_ops` 인덱스를 추가하면 Index Scan이 나왔다.

확인 삼아 Wikipedia Geohash 문서의 예시(위도 57.64911, 경도 10.40744)를 11자리로 인코딩하면 `u4pruydqqvj`가 나온다. 서울시청 근처(37.5665, 126.9780)는 6자리로 `wydm9q`다.

## 3. 함정: 경계 문제

가까운 두 점이 **다른 칸**에 있을 수 있다. 칸 경계 바로 양옆에 있으면 접두사가 전혀 다르게 시작하기도 한다. 내 칸만 검색하면 바로 옆 매장을 놓친다.

![검색 지점이 칸 경계 근처에 있으면 바로 옆 매장이 다른 칸에 있어 내 칸만 보면 놓치고, 이웃 8칸까지 후보로 본 뒤 거리를 다시 계산해야 찾는다](./img-1.svg)

대응은 단순하다. **내 칸과 이웃 8칸, 모두 9칸**을 검색한다.

```kotlin
fun cellSize(precision: Int): Pair<Double, Double> {
    val bits = precision * 5
    val lngBits = (bits + 1) / 2 // 경도가 먼저라 홀수일 때 한 비트 더 가진다
    val latBits = bits / 2
    return 180.0 / (1 shl latBits) to 360.0 / (1 shl lngBits)
}

fun searchCells(lat: Double, lng: Double, precision: Int): List<String> {
    val (latStep, lngStep) = cellSize(precision)
    return buildList {
        for (dLat in -1..1) for (dLng in -1..1) {
            val nLat = (lat + dLat * latStep).coerceIn(-90.0, 90.0)
            val nLng = (lng + dLng * lngStep + 540.0) % 360.0 - 180.0 // 날짜변경선을 넘으면 반대편으로
            add(Geohash.encode(nLat, nLng, precision))
        }
    }.distinct()
}
```

`searchCells(37.5665, 126.9780, 5)`는 `wydm9`와 그 이웃 8칸을 돌려준다. 경도를 감싸는 처리가 없으면 경도 179.99도 근처에서 오른쪽 이웃이 180도를 넘어 엉뚱한 칸이 된다. 감싸면 반대편(-180도 쪽) 칸 `2pb`, `800`, `802`가 이웃으로 나온다. 극지방은 위도를 자르기만 했으니, 거기까지 다뤄야 하면 이 부분을 더 손봐야 한다.

```sql
CREATE INDEX idx_store_geohash5 ON store (left(geohash, 5));

SELECT * FROM store WHERE left(geohash, 5) IN (:cells);
```

자릿수를 고정해 쓰면 이렇게 앞 5글자에 표현식 인덱스를 거는 편이 단순하다. `IN` 목록 9개가 인덱스 조회 9번이 된다.

자릿수는 **셀의 짧은 변이 검색 반경보다 큰 쪽**을 고른다. 9칸을 보면 지점이 칸 어디에 있든 어느 방향으로나 최소 한 칸 폭은 덮이기 때문이다. 반경 2km면 6자리(세로 약 0.6km)로는 부족하고, 5자리(서울에서 가로 약 3.9km, 세로 약 4.9km)면 충분하다.

## 4. 다른 선택지와 비교

| 방법 | 장점 | 단점 |
|---|---|---|
| 전체 거리 계산 | 구현 쉬움, 정확 | 데이터 늘면 느림 |
| Geohash + B-tree | 일반 DB·캐시 키로 쓰기 쉬움 | 경계 처리 필요, 후보 후처리 필요 |
| 공간 인덱스(PostGIS, MySQL SPATIAL) | 반경·다각형 검색을 DB가 처리 | DB 기능 의존, 운영 지식 필요 |

Redis의 `GEOADD`·`GEOSEARCH`도 내부적으로 geohash 값을 sorted set 점수로 쓴다. 직접 구현하지 않아도 같은 원리를 쓰는 셈이다.

## 실무에서는

- PostgreSQL을 쓰면 먼저 **PostGIS**를 검토한다. 반경 검색은 DB에 맡기는 편이 정확하다.
- Geohash는 **캐시 키·샤딩 키·집계 단위**로 더 자주 쓴다. "6자리 칸별 주문 수" 같은 집계가 문자열 GROUP BY 하나로 끝난다.
- 직접 쓸 때는 **이웃 9칸 + 후보 거리 재계산**을 빼먹지 않는다. 이 두 가지가 빠지면 결과가 틀린다.
