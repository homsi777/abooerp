package com.abooerp.dataentry.printer

/**
 * Contact numbers printed under the company name on a receipt. A branch
 * that has its own numbers prints ONLY those (never the company ones);
 * every other branch keeps the company default.
 *
 * Keyed by branch id (stable) — names can be edited in the office app.
 */
object BranchContacts {
    private val byBranchId = mapOf(
        // فرع دمشق
        "50d482bd-f98c-4b99-9b1c-d7d717331cd9" to "0980349474   -   0945487757",
        // فرع حماة
        "7259caa9-fe61-4496-b6f7-346907a69dac" to "0932405990   -   0935616129",
    )

    fun forBranch(branchId: String?): String? = branchId?.let { byBranchId[it] }
}
