//! Pure cost calculation parity tests (`native/ocx-core-wasm/src/cost.rs`).

use ocx_core_wasm::abi::{ABI_VERSION, dispatch_json};
use ocx_core_wasm::cost::{
    CACHE_WRITE_1H_OVER_5M, ConfirmedPriorityRelation, ContextTierName, ContextTierRule, Cost4,
    CostError, CostTokens, CostTokensU64, ExtraTokenRates, MAX_COST_TOKENS, MAX_CREDIT_PRICE_USD,
    MAX_PROVIDER_CREDITS, PriceEntrySource, PriceTableEntry, PromptLengthComparison,
    PromptLengthPricing, ProviderCost, UnpricedReason, UsageCostRequest, UsageStatus,
    UsageTokenCounts, calculate_cache_hit_rate, calculate_cost, calculate_cost_u64,
    evaluate_usage_cost, normalize_cost_tokens, provider_cost_total, sum_provider_costs,
    usd_to_micro_usd, valid_provider_cost,
};
use serde_json::{Value, json};

fn call(op: &str, payload: Value) -> Value {
    let raw = dispatch_json(&json!({ "op": op, "payload": payload }).to_string());
    serde_json::from_str(&raw).unwrap()
}

fn assert_within_micro_usd(actual: f64, expected: f64, label: &str) {
    let diff = (actual - expected).abs();
    assert!(
        diff <= 1e-6,
        "{label}: actual={actual} expected={expected} diff={diff} (> 1e-6 USD)"
    );
}

#[test]
fn token_counts_above_u32_max_are_integer_safe_and_micro_usd_exact() {
    let input_raw: u64 = 5_000_000_000;
    let cache_read: u64 = 3_000_000_000;
    let cache_write: u64 = 1_000_000_000;
    let cache_write_1h: u64 = 400_000_000;
    let output: u64 = 4_500_000_000;

    let usage = UsageTokenCounts {
        input_tokens: input_raw as f64,
        output_tokens: output as f64,
        cache_read_input_tokens: Some(cache_read as f64),
        cache_creation_input_tokens: Some(cache_write as f64),
        cache_creation_1h_input_tokens: Some(cache_write_1h as f64),
        ..Default::default()
    };
    let normalized = normalize_cost_tokens(&usage).expect("valid > 2^32 usage");
    assert_eq!(normalized.input, 1_000_000_000.0);
    assert_eq!(normalized.output, 4_500_000_000.0);
    assert_eq!(normalized.cache_read, 3_000_000_000.0);
    assert_eq!(normalized.cache_write, 1_000_000_000.0);
    assert_eq!(normalized.cache_write_1h, Some(400_000_000.0));

    let rates = Cost4 {
        input: 3.0,
        output: 15.0,
        cache_read: 0.3,
        cache_write: 3.75,
    };
    let from_f64 = calculate_cost(&normalized, &rates, None).unwrap();
    let from_u64 = calculate_cost_u64(
        &CostTokensU64 {
            input: 1_000_000_000,
            output,
            cache_read,
            cache_write,
            cache_write_1h: Some(cache_write_1h),
        },
        &rates,
    )
    .unwrap();
    assert_eq!(from_f64, from_u64);
    assert_within_micro_usd(from_f64.input, 3_000.0, "input");
    assert_within_micro_usd(from_f64.output, 67_500.0, "output");
    assert_within_micro_usd(from_f64.cache_read, 900.0, "cache_read");
    assert_within_micro_usd(from_f64.cache_write, 4_650.0, "cache_write");
    assert_within_micro_usd(from_f64.total, 76_050.0, "total");
    assert_eq!(usd_to_micro_usd(from_f64.total), Some(76_050_000_000));

    let at_bound = calculate_cost_u64(
        &CostTokensU64 {
            input: MAX_COST_TOKENS,
            ..Default::default()
        },
        &Cost4 {
            input: 2.0,
            output: 10.0,
            cache_read: 0.2,
            cache_write: 2.5,
        },
    )
    .unwrap();
    assert_within_micro_usd(at_bound.total, 2_000_000.0, "at MAX_COST_TOKENS");

    let over_bound = calculate_cost_u64(
        &CostTokensU64 {
            input: MAX_COST_TOKENS + 1,
            ..Default::default()
        },
        &rates,
    );
    assert_eq!(over_bound, Err(CostError::TokensOutOfBounds));
}

#[test]
fn cache_read_fallback_and_1h_cache_write_tiers_match_ts() {
    let usage = UsageTokenCounts {
        input_tokens: 1_000.0,
        output_tokens: 200.0,
        cached_input_tokens: Some(800.0),
        cache_creation_input_tokens: Some(300.0),
        cache_creation_1h_input_tokens: Some(500.0),
        ..Default::default()
    };
    let tokens = normalize_cost_tokens(&usage).unwrap();
    assert_eq!(tokens.cache_read, 500.0);
    assert_eq!(tokens.cache_write, 300.0);
    assert_eq!(tokens.input, 200.0);
    assert_eq!(tokens.cache_write_1h, Some(300.0));

    let rates = Cost4 {
        input: 5.0,
        output: 25.0,
        cache_read: 0.5,
        cache_write: 6.25,
    };
    let cost = calculate_cost(&tokens, &rates, None).unwrap();
    let expected_write = 6.25 * CACHE_WRITE_1H_OVER_5M * 300.0 / 1_000_000.0;
    assert_within_micro_usd(cost.cache_write, expected_write, "1h cache write clamped");

    let invalid = UsageTokenCounts {
        input_tokens: 100.0,
        output_tokens: 10.0,
        cache_read_input_tokens: Some(80.0),
        cache_creation_input_tokens: Some(30.0),
        ..Default::default()
    };
    assert_eq!(normalize_cost_tokens(&invalid), None);
}

#[test]
fn missing_prices_custom_overlays_zero_rates_and_modalities() {
    let table = vec![
        PriceTableEntry {
            provider: "anthropic".to_string(),
            model_id: "claude-opus-5-5".to_string(),
            cost4: Cost4 {
                input: 4.0,
                output: 20.0,
                cache_read: 0.2,
                cache_write: 5.0,
            },
            ..Default::default()
        },
        PriceTableEntry {
            provider: "zero-catalog".to_string(),
            model_id: "free-ish".to_string(),
            cost4: Cost4::default(),
            ..Default::default()
        },
        PriceTableEntry {
            provider: "relay".to_string(),
            model_id: "gpt-6".to_string(),
            cost4: Cost4 {
                input: 2.0,
                output: 10.0,
                cache_read: 0.2,
                cache_write: 2.5,
            },
            multiplier: Some(1.5),
            ..Default::default()
        },
    ];
    let overlays = vec![PriceTableEntry {
        provider: "custom".to_string(),
        model_id: "private-free".to_string(),
        cost4: Cost4::default(),
        ..Default::default()
    }];
    let sample_usage = Some(UsageTokenCounts {
        input_tokens: 1_000.0,
        output_tokens: 500.0,
        ..Default::default()
    });

    let missing = evaluate_usage_cost(&UsageCostRequest {
        usage: sample_usage,
        provider: Some("anthropic".to_string()),
        model_id: Some("unknown-model".to_string()),
        price_table: Some(table.clone()),
        user_overlays: Some(overlays.clone()),
        ..Default::default()
    });
    assert!(!missing.priced);
    assert_eq!(missing.unpriced_reason, Some(UnpricedReason::MissingPrice));

    let zero_cat = evaluate_usage_cost(&UsageCostRequest {
        usage: sample_usage,
        provider: Some("zero-catalog".to_string()),
        model_id: Some("free-ish".to_string()),
        price_table: Some(table.clone()),
        user_overlays: Some(overlays.clone()),
        ..Default::default()
    });
    assert!(!zero_cat.priced);
    assert_eq!(zero_cat.unpriced_reason, Some(UnpricedReason::MissingPrice));

    let relay = evaluate_usage_cost(&UsageCostRequest {
        usage: sample_usage,
        provider: Some("relay".to_string()),
        model_id: Some("gpt-6".to_string()),
        price_table: Some(table),
        ..Default::default()
    });
    assert!(relay.priced);
    assert_within_micro_usd(
        relay.cost.unwrap().total,
        (1_000.0 * 3.0 + 500.0 * 15.0) / 1e6,
        "relay 1.5x",
    );

    let zero_user = evaluate_usage_cost(&UsageCostRequest {
        usage: sample_usage,
        provider: Some("custom".to_string()),
        model_id: Some("private-free".to_string()),
        user_overlays: Some(overlays),
        ..Default::default()
    });
    assert!(zero_user.priced);
    assert_eq!(zero_user.price_source, Some(PriceEntrySource::User));
    assert_eq!(zero_user.cost.unwrap().total, 0.0);

    let reported_fallback = evaluate_usage_cost(&UsageCostRequest {
        usage: sample_usage,
        provider: Some("openrouter".to_string()),
        model_id: Some("unknown".to_string()),
        accept_reported_cost: true,
        reported_provider_cost: Some(ProviderCost {
            input: 0.01,
            output: 0.02,
            cache_read: 0.001,
            cache_write: 0.0,
        }),
        ..Default::default()
    });
    assert!(reported_fallback.priced);
    assert_eq!(reported_fallback.reported_cost, Some(true));
    assert_within_micro_usd(reported_fallback.cost.unwrap().total, 0.031, "reported");

    let modality = calculate_cost(
        &CostTokens {
            input: 100_000.0,
            output: 50_000.0,
            reasoning: Some(200_000.0),
            audio_input: Some(10_000.0),
            audio_output: Some(5_000.0),
            image_input: Some(20_000.0),
            image_output: Some(10_000.0),
            ..Default::default()
        },
        &Cost4 {
            input: 2.0,
            output: 8.0,
            cache_read: 0.2,
            cache_write: 0.0,
        },
        Some(&ExtraTokenRates {
            reasoning: Some(12.0),
            audio_input: Some(32.0),
            audio_output: Some(64.0),
            image_input: Some(5.0),
            image_output: Some(40.0),
        }),
    )
    .unwrap();
    assert_within_micro_usd(modality.reasoning.unwrap(), 2.4, "reasoning");
    assert_within_micro_usd(modality.audio.unwrap(), 0.64, "audio");
    assert_within_micro_usd(modality.image.unwrap(), 0.5, "image");
    assert_within_micro_usd(modality.total, 4.14, "modality total");
}

#[test]
fn long_context_tiers_custom_thresholds_ultrafast_and_priority_relations() {
    let base = Cost4 {
        input: 2.0,
        output: 10.0,
        cache_read: 0.2,
        cache_write: 2.5,
    };
    let openai_long = ContextTierRule {
        threshold_input_tokens: 272_000.0,
        inclusive: false,
        multiplier: Cost4 {
            input: 2.0,
            output: 1.5,
            cache_read: 2.0,
            cache_write: 2.0,
        },
        confirmed_priority_relation: Some(ConfirmedPriorityRelation::Stack),
    };
    let stacked = evaluate_usage_cost(&UsageCostRequest {
        usage: Some(UsageTokenCounts {
            input_tokens: 280_000.0,
            output_tokens: 1_000.0,
            cache_read_input_tokens: Some(200_000.0),
            ..Default::default()
        }),
        cost4: Some(base),
        context_tier: Some(openai_long),
        confirmed_fast: true,
        priority_multiplier: Some(2.0),
        cache_observed: Some(true),
        observed_input_tokens: Some(280_000.0),
        cache_read_tokens: Some(200_000.0),
        ..Default::default()
    });
    assert!(stacked.priced);
    assert_eq!(stacked.context_tier, Some(ContextTierName::Long));
    assert_eq!(stacked.priority_multiplier, Some(2.0));
    assert_eq!(stacked.priority_lower_bound, None);
    let cost = stacked.cost.unwrap();
    assert_within_micro_usd(cost.input, 80_000.0 * 8.0 / 1e6, "stacked input");
    assert_within_micro_usd(cost.output, 1_000.0 * 30.0 / 1e6, "stacked output");
    assert_within_micro_usd(cost.cache_read, 200_000.0 * 0.8 / 1e6, "stacked cache_read");
    assert_within_micro_usd(
        stacked.cache_hit_rate.unwrap(),
        200_000.0 / 280_000.0,
        "cache_hit_rate",
    );

    // Flat policy suppresses automatic long-context tier.
    let flat = evaluate_usage_cost(&UsageCostRequest {
        usage: Some(UsageTokenCounts {
            input_tokens: 300_000.0,
            output_tokens: 1_000.0,
            ..Default::default()
        }),
        cost4: Some(base),
        prompt_length_pricing: Some(PromptLengthPricing::Flat),
        context_tier: Some(openai_long),
        ..Default::default()
    });
    assert_eq!(flat.context_tier, None);
    assert_within_micro_usd(
        flat.cost.unwrap().total,
        (300_000.0 * 2.0 + 1_000.0 * 10.0) / 1e6,
        "flat total",
    );

    // Exclusive confirmed priority suppresses long-context tier and applies priority multiplier.
    let exclusive_rule = ContextTierRule {
        confirmed_priority_relation: Some(ConfirmedPriorityRelation::Exclusive),
        ..openai_long
    };
    let exclusive = evaluate_usage_cost(&UsageCostRequest {
        usage: Some(UsageTokenCounts {
            input_tokens: 300_000.0,
            output_tokens: 1_000.0,
            ..Default::default()
        }),
        cost4: Some(base),
        context_tier: Some(exclusive_rule),
        confirmed_fast: true,
        priority_multiplier: Some(2.0),
        ..Default::default()
    });
    assert_eq!(exclusive.context_tier, None);
    assert_eq!(exclusive.priority_multiplier, Some(2.0));
    assert_within_micro_usd(
        exclusive.cost.unwrap().total,
        (300_000.0 * 4.0 + 1_000.0 * 20.0) / 1e6,
        "exclusive priority total",
    );

    // Ultrafast suppresses priority_multiplier and becomes lower-bound when non-stacking long context applies.
    let non_stack_long = ContextTierRule {
        threshold_input_tokens: 200_000.0,
        inclusive: true,
        multiplier: Cost4 {
            input: 2.0,
            output: 2.0,
            cache_read: 2.0,
            cache_write: 2.0,
        },
        confirmed_priority_relation: Some(ConfirmedPriorityRelation::LowerBound),
    };
    let uf_long = evaluate_usage_cost(&UsageCostRequest {
        usage: Some(UsageTokenCounts {
            input_tokens: 200_000.0,
            output_tokens: 1_000.0,
            ..Default::default()
        }),
        cost4: Some(base),
        context_tier: Some(non_stack_long),
        priority_multiplier: Some(2.0),
        ultrafast_multiplier: Some(6.0),
        ..Default::default()
    });
    assert_eq!(uf_long.priority_multiplier, None);
    assert_eq!(uf_long.priority_lower_bound, Some(true));
    assert_within_micro_usd(
        uf_long.cost.unwrap().total,
        (200_000.0 * 4.0 + 1_000.0 * 20.0) / 1e6,
        "ultrafast non-stacking floor",
    );

    // Custom gte threshold at exact boundary with lower-bound confirmed priority.
    let custom_above = Cost4 {
        input: 6.0,
        output: 30.0,
        cache_read: 1.0,
        cache_write: 0.0,
    };
    let custom_res = evaluate_usage_cost(&UsageCostRequest {
        usage: Some(UsageTokenCounts {
            input_tokens: 200_000.0,
            output_tokens: 1_000.0,
            ..Default::default()
        }),
        cost4: Some(base),
        prompt_length_pricing: Some(PromptLengthPricing::Custom {
            threshold_tokens: 200_000.0,
            comparison: PromptLengthComparison::Gte,
            rates: custom_above,
        }),
        context_tier: Some(non_stack_long),
        confirmed_fast: true,
        priority_multiplier: Some(2.0),
        ..Default::default()
    });
    assert!(custom_res.priced);
    assert_eq!(custom_res.custom_threshold_applied, Some(true));
    assert_eq!(custom_res.priority_lower_bound, Some(true));
    assert_eq!(custom_res.priority_multiplier, None);
    assert_within_micro_usd(
        custom_res.cost.unwrap().total,
        (200_000.0 * 6.0 + 1_000.0 * 30.0) / 1e6,
        "custom gte lower-bound total",
    );
}

#[test]
fn zero_negative_unmeasured_credits_and_provider_cost_edges() {
    for status in [UsageStatus::Unreported, UsageStatus::Unsupported] {
        let res = call(
            "calculate_usage_cost",
            json!({
                "usageStatus": status,
                "usage": { "inputTokens": 1000, "outputTokens": 100 },
                "cost4": { "input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75 }
            }),
        );
        assert_eq!(res["ok"], json!(true));
        assert_eq!(res["abiVersion"], json!(ABI_VERSION));
        assert_eq!(res["data"]["priced"], json!(false));
        assert_eq!(res["data"]["unpricedReason"], json!("unmeasured_usage"));
    }

    let neg = call(
        "calculate_usage_cost",
        json!({
            "usageStatus": "reported",
            "usage": { "inputTokens": -10, "outputTokens": 100 },
            "cost4": { "input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75 }
        }),
    );
    assert_eq!(neg["ok"], json!(true));
    assert_eq!(neg["data"]["priced"], json!(false));
    assert_eq!(neg["data"]["unpricedReason"], json!("invalid_usage"));

    let zero = call(
        "calculate_usage_cost",
        json!({
            "usageStatus": "reported",
            "usage": { "inputTokens": -0.0, "outputTokens": 0 },
            "cost4": { "input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75 }
        }),
    );
    assert_eq!(zero["data"]["priced"], json!(true));
    assert_eq!(zero["data"]["cost"]["total"], json!(0.0));

    let custom_abi = call(
        "calculate_usage_cost",
        json!({
            "usageStatus": "reported",
            "usage": { "inputTokens": 100001, "outputTokens": 1000 },
            "cost4": { "input": 0.1, "output": 0.5, "cacheRead": 0.01, "cacheWrite": 0.125 },
            "promptLengthPricing": {
                "mode": "custom",
                "thresholdTokens": 100000,
                "comparison": "gt",
                "rates": { "input": 0.5, "output": 2.5, "cacheRead": 0.05, "cacheWrite": 0.625 }
            }
        }),
    );
    assert_eq!(custom_abi["ok"], json!(true));
    assert_eq!(custom_abi["data"]["priced"], json!(true));
    assert_eq!(custom_abi["data"]["customThresholdApplied"], json!(true));
    assert_within_micro_usd(
        custom_abi["data"]["cost"]["total"].as_f64().unwrap(),
        (100_001.0 * 0.5 + 1_000.0 * 2.5) / 1e6,
        "custom ABI total",
    );

    let credit_ok = call(
        "calculate_usage_cost",
        json!({
            "usageStatus": "estimated",
            "usage": { "inputTokens": 100, "outputTokens": 1, "cacheReadInputTokens": 101, "providerCredits": 1.95 },
            "cost4": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5 },
            "creditPriceUsd": 0.04
        }),
    );
    assert_eq!(credit_ok["data"]["priced"], json!(true));
    assert_within_micro_usd(
        credit_ok["data"]["cost"]["total"].as_f64().unwrap(),
        1.95 * 0.04,
        "credit billing total",
    );
    assert_eq!(
        credit_ok["data"]["billing"]["source"],
        json!("provider-credits")
    );

    let credit_over = call(
        "calculate_usage_cost",
        json!({
            "usageStatus": "estimated",
            "usage": { "inputTokens": 100, "outputTokens": 10, "providerCredits": MAX_PROVIDER_CREDITS + 1.0 },
            "cost4": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5 },
            "creditPriceUsd": MAX_CREDIT_PRICE_USD
        }),
    );
    assert_eq!(credit_over["data"]["priced"], json!(false));
    assert_eq!(
        credit_over["data"]["unpricedReason"],
        json!("credit_unrepresentable")
    );

    let p1 = ProviderCost {
        input: 0.125,
        output: 0.25,
        cache_read: 0.01,
        cache_write: 0.015,
    };
    let p2 = ProviderCost {
        input: 0.5,
        output: 1.0,
        cache_read: 0.05,
        cache_write: 0.05,
    };
    assert_eq!(valid_provider_cost(&p1), Some(p1));
    assert_within_micro_usd(provider_cost_total(&p1), 0.4, "p1 total");
    let summed = sum_provider_costs(&[Some(p1), Some(p2)]).unwrap();
    assert_within_micro_usd(provider_cost_total(&summed), 2.0, "summed total");
    assert_eq!(sum_provider_costs(&[Some(p1), None]), None);
    assert_eq!(sum_provider_costs(&[]), None);

    let abi_sum = call(
        "sum_provider_costs",
        json!({
            "readings": [
                { "input": 0.125, "output": 0.25, "cacheRead": 0.01, "cacheWrite": 0.015 },
                { "input": 0.5, "output": 1.0, "cacheRead": 0.05, "cacheWrite": 0.05 }
            ]
        }),
    );
    assert_eq!(abi_sum["ok"], json!(true));
    assert_within_micro_usd(abi_sum["data"]["total"].as_f64().unwrap(), 2.0, "abi sum");

    assert_eq!(calculate_cache_hit_rate(false, 100.0, 50.0), None);
    assert_eq!(calculate_cache_hit_rate(true, 0.0, 50.0), None);
    assert_eq!(calculate_cache_hit_rate(true, 100.0, 150.0), Some(1.0));

    // PromptLengthPricing::Custom rejects array structs and object enums via input.rs.
    let bad_rates = call(
        "calculate_usage_cost",
        json!({
            "usage": { "inputTokens": 200000, "outputTokens": 100 },
            "cost4": { "input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0 },
            "promptLengthPricing": {
                "mode": "custom",
                "thresholdTokens": 100000,
                "comparison": "gt",
                "rates": [2, 3, 0, 0]
            }
        }),
    );
    assert_eq!(bad_rates["ok"], json!(false));
    assert_eq!(bad_rates["error"]["code"], json!("invalid_json"));

    let bad_cmp = call(
        "calculate_usage_cost",
        json!({
            "usage": { "inputTokens": 200000, "outputTokens": 100 },
            "cost4": { "input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0 },
            "promptLengthPricing": {
                "mode": "custom",
                "thresholdTokens": 100000,
                "comparison": { "gt": null },
                "rates": { "input": 2, "output": 3, "cacheRead": 0, "cacheWrite": 0 }
            }
        }),
    );
    assert_eq!(bad_cmp["ok"], json!(false));
    assert_eq!(bad_cmp["error"]["code"], json!("invalid_json"));

    // Explicit null for defaulted non-Option fields is rejected consistently.
    for field in ["usageStatus", "confirmedFast", "acceptReportedCost"] {
        let null_field = call(
            "calculate_usage_cost",
            json!({
                field: null,
                "usage": { "inputTokens": 100, "outputTokens": 10 },
                "cost4": { "input": 1, "output": 1, "cacheRead": 0, "cacheWrite": 0 }
            }),
        );
        assert_eq!(null_field["ok"], json!(false), "{field}");
        assert_eq!(
            null_field["error"]["code"],
            json!("invalid_json"),
            "{field}"
        );
    }

    // Direct negative req.tokens cannot bypass validation through reported_cost_fallback.
    let neg_direct_reported = call(
        "calculate_usage_cost",
        json!({
            "tokens": { "input": -5, "output": -10, "cacheRead": 0, "cacheWrite": 0 },
            "acceptReportedCost": true,
            "reportedProviderCost": { "input": 0.01, "output": 0.02, "cacheRead": 0, "cacheWrite": 0 }
        }),
    );
    assert_eq!(neg_direct_reported["ok"], json!(true));
    assert_eq!(neg_direct_reported["data"]["priced"], json!(false));
    assert_eq!(neg_direct_reported["data"]["tokens"], json!(null));
}
