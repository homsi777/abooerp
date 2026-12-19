package com.abooerp.dataentry.data

import java.util.Locale

/** "16$ / 2,352 SY" — display only; the stored amount stays in USD. */
fun formatUsdWithSyp(amountUsd: Double, rate: Double): String {
    val usd = "%.2f".format(Locale.US, amountUsd).trimEnd('0').trimEnd('.').ifEmpty { "0" }
    if (rate <= 0 || amountUsd <= 0) return "$usd$"
    val syp = "%,d".format(Locale.US, Math.round(amountUsd * rate))
    return "$usd$ / $syp SY"
}
