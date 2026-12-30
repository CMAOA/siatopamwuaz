// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::time::Duration;

#[tauri::command]
fn get_market_klines(symbol: String, interval: String, limit: u16) -> Result<String, String> {
    // Only public spot-market symbols and intervals used by the strategy are allowed.
    let symbol = match symbol.as_str() {
        "BNBUSDT" | "BTCUSDT" | "ETHUSDT" => symbol,
        _ => return Err("Unsupported market symbol.".to_string()),
    };
    let interval = match interval.as_str() {
        "1m" | "5m" => interval,
        _ => return Err("Unsupported candle interval.".to_string()),
    };
    let limit = limit.clamp(80, 500);

    let client = reqwest::blocking::Client::builder()
        .connect_timeout(Duration::from_secs(3))
        .timeout(Duration::from_secs(6))
        .user_agent("PancakeWizard/1.2 market-data-client")
        .build()
        .map_err(|error| format!("Could not create market-data client: {error}"))?;

    // Binance documents these public REST hosts as alternatives. The first
    // host is dedicated to unauthenticated market data; the others are
    // fallbacks for networks where a particular CDN/route is unavailable.
    let hosts = [
        "https://data-api.binance.vision",
        "https://api-gcp.binance.com",
        "https://api.binance.com",
        "https://api1.binance.com",
        "https://api2.binance.com",
        "https://api3.binance.com",
        "https://api4.binance.com",
    ];
    let mut last_error = String::from("No market-data endpoint responded.");

    for host in hosts {
        let url = format!(
            "{host}/api/v3/klines?symbol={symbol}&interval={interval}&limit={limit}"
        );
        match client.get(url).send() {
            Ok(response) if response.status().is_success() => {
                return response
                    .text()
                    .map_err(|error| format!("Could not read market-data response: {error}"));
            }
            Ok(response) => {
                last_error = format!(
                    "Market-data endpoint returned HTTP {} for {symbol}/{interval}.",
                    response.status()
                );
            }
            Err(error) => {
                last_error = format!("Market-data request failed: {error}");
            }
        }
    }

    Err(format!(
        "Binance market data unavailable for {symbol}/{interval}. All configured endpoints failed: {last_error}"
    ))
}

fn main() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![get_market_klines])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
