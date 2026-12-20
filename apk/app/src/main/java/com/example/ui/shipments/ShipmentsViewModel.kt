package com.example.ui.shipments

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.example.data.Shipment
import com.example.data.ShipmentActionRequest
import com.example.data.ShipmentPortalDetails
import com.example.data.CreateShipmentRequest
import com.example.network.ApiService
import java.io.IOException
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

sealed class ShipmentsState {
    object Loading : ShipmentsState()
    data class Success(val shipments: List<Shipment>, val selectedDate: String) : ShipmentsState()
    data class Error(val message: String) : ShipmentsState()
}

class ShipmentsViewModel(private val apiService: ApiService) : ViewModel() {
    private val damascusZone = ZoneId.of("Asia/Damascus")

    private val _selectedDate = MutableStateFlow(todayIso())
    val selectedDate: StateFlow<String> = _selectedDate.asStateFlow()

    private val _uiState = MutableStateFlow<ShipmentsState>(ShipmentsState.Loading)
    val uiState: StateFlow<ShipmentsState> = _uiState.asStateFlow()

    private val _actionState = MutableStateFlow<String?>(null)
    val actionState: StateFlow<String?> = _actionState.asStateFlow()
    private val _details = MutableStateFlow<Map<String, ShipmentPortalDetails>>(emptyMap())
    val details: StateFlow<Map<String, ShipmentPortalDetails>> = _details.asStateFlow()

    init {
        loadShipments()
    }

    fun setSelectedDate(date: String) {
        _selectedDate.value = date
        loadShipments()
    }

    fun selectToday() = setSelectedDate(todayIso())

    fun selectYesterday() = setSelectedDate(LocalDate.now(damascusZone).minusDays(1).toString())

    fun loadShipments() {
        if (lastSearchQuery.length >= 2) searchAll(lastSearchQuery, immediate = true)
        viewModelScope.launch {
            _uiState.value = ShipmentsState.Loading
            val date = _selectedDate.value
            try {
                val res = apiService.getShipments(date)
                if (res.success && res.data != null) {
                    _uiState.value = ShipmentsState.Success(res.data, date)
                } else {
                    _uiState.value = ShipmentsState.Error(res.error ?: "خطأ في تحميل الشحنات")
                }
            } catch (e: retrofit2.HttpException) {
                if (e.code() == 401) {
                    _uiState.value = ShipmentsState.Error("انتهت الجلسة، يرجى تسجيل الدخول مجدداً")
                } else if (e.code() >= 500) {
                    _uiState.value = ShipmentsState.Error("حدث خطأ في الخادم")
                } else {
                    _uiState.value = ShipmentsState.Error("استجابة غير متوقعة من الخادم")
                }
            } catch (e: Exception) {
                if (e.message?.contains("401") == true || e.message?.contains("Unauthorized") == true) {
                    _uiState.value = ShipmentsState.Error("انتهت الجلسة، يرجى تسجيل الدخول مجدداً")
                } else if (e is IOException) {
                    _uiState.value = ShipmentsState.Error("تعذر الاتصال بالخادم")
                } else {
                    _uiState.value = ShipmentsState.Error("استجابة غير متوقعة من الخادم")
                }
            }
        }
    }

    sealed class SearchState {
        object Idle : SearchState()
        object Loading : SearchState()
        data class Results(val query: String, val shipments: List<Shipment>) : SearchState()
        data class Error(val message: String) : SearchState()
    }

    private val _search = MutableStateFlow<SearchState>(SearchState.Idle)
    val search: StateFlow<SearchState> = _search.asStateFlow()
    private var searchJob: kotlinx.coroutines.Job? = null
    private var lastSearchQuery: String = ""

    /** الشحنة من قائمة اليوم أو من نتائج البحث (لفتح التفاصيل). */
    fun findShipment(id: String): Shipment? {
        (_uiState.value as? ShipmentsState.Success)?.shipments?.find { it.id == id }?.let { return it }
        return (_search.value as? SearchState.Results)?.shipments?.find { it.id == id }
    }

    /** بحث في كل شحنات هذا الوكيل منذ بداية السنة (الخادم يطبّق نطاق الوكيل). */
    fun searchAll(query: String, immediate: Boolean = false) {
        searchJob?.cancel()
        val q = query.trim()
        lastSearchQuery = q
        if (q.length < 2) {
            _search.value = SearchState.Idle
            return
        }
        searchJob = viewModelScope.launch {
            if (!immediate) kotlinx.coroutines.delay(400) // debounce typing
            _search.value = SearchState.Loading
            try {
                val res = apiService.getShipments(search = q)
                _search.value = if (res.success && res.data != null) {
                    SearchState.Results(q, res.data)
                } else {
                    SearchState.Error(res.error ?: "تعذر البحث")
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: IOException) {
                _search.value = SearchState.Error("تعذر الاتصال بالخادم")
            } catch (e: Exception) {
                _search.value = SearchState.Error("تعذر البحث")
            }
        }
    }

    fun markAgentReceived(id: String) = performAction(id) { apiService.markAgentReceived(id, ShipmentActionRequest()) }
    fun markInTransit(id: String) = performAction(id) { apiService.markInTransit(id, ShipmentActionRequest()) }
    fun markArrived(id: String) = performAction(id) { apiService.markArrived(id, ShipmentActionRequest()) }
    fun markOutForDelivery(id: String) = performAction(id) { apiService.markOutForDelivery(id, ShipmentActionRequest()) }
    fun deliverShipment(id: String, note: String) = performAction(id) { apiService.deliverShipment(id, ShipmentActionRequest(note)) }
    fun requestReturnShipment(id: String, reason: String) = performAction(id) { apiService.requestReturnShipment(id, ShipmentActionRequest(reason)) }
    fun markReturnedShipment(id: String) = performAction(id) { apiService.markReturnedShipment(id, ShipmentActionRequest()) }

    fun createShipment(request: CreateShipmentRequest) {
        viewModelScope.launch {
            _actionState.value = "جاري إنشاء الشحنة..."
            try {
                val response = apiService.createShipment(request)
                if (response.success) {
                    _actionState.value = "تم إنشاء الشحنة بنجاح"
                    loadShipments()
                } else {
                    _actionState.value = response.error ?: "تعذر إنشاء الشحنة"
                }
            } catch (e: Exception) {
                _actionState.value = if (e is IOException) "تعذر الاتصال بالخادم" else "تعذر إنشاء الشحنة"
            }
        }
    }

    fun loadShipmentDetails(id: String) {
        viewModelScope.launch {
            try {
                val response = apiService.getShipmentDetails(id)
                if (response.success && response.data != null) {
                    _details.value = _details.value + (id to response.data)
                }
            } catch (_: Exception) {
                // The list row remains a safe fallback if the detail endpoint is temporarily unavailable.
            }
        }
    }

    private fun performAction(id: String, action: suspend () -> com.example.data.ApiResponse<Unit>) {
        viewModelScope.launch {
            _actionState.value = "جاري تنفيذ العملية..."
            try {
                val response = action()
                if (response.success) {
                    _actionState.value = "تمت العملية بنجاح"
                    loadShipments()
                } else {
                    _actionState.value = response.error ?: "حدث خطأ أثناء التنفيذ"
                }
            } catch (e: Exception) {
                _actionState.value = if (e is IOException) "تعذر الاتصال بالخادم" else "تعذر تنفيذ العملية"
            }
        }
    }

    fun clearActionState() {
        _actionState.value = null
    }

    private fun todayIso(): String = LocalDate.now(damascusZone).toString()

    class Factory(private val apiService: ApiService) : ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : ViewModel> create(modelClass: Class<T>): T {
            return ShipmentsViewModel(apiService) as T
        }
    }
}
