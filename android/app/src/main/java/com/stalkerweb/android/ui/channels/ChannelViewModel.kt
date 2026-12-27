package com.stalkerweb.android.ui.channels

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.stalkerweb.android.data.api.Channel
import com.stalkerweb.android.data.api.Group
import com.stalkerweb.android.data.api.NowNextEntry
import com.stalkerweb.android.data.prefs.WatchedChannel
import com.stalkerweb.android.data.repository.ChannelRepository
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import retrofit2.HttpException

enum class ChannelTab { ALL, FAVORITES }

data class ChannelUiState(
    val channels: List<Channel>      = emptyList(),
    val logoMap: Map<String, String> = emptyMap(),
    val favoriteIds: Set<String>     = emptySet(),
    val groups: List<Group>          = emptyList(),
    val nowNext: Map<String, NowNextEntry> = emptyMap(),
    val recentChannels: List<WatchedChannel> = emptyList(),
    val selectedGroupId: String?     = null,
    val query: String                = "",
    val tab: ChannelTab              = ChannelTab.ALL,
    val loading: Boolean             = true,
    val error: String?               = null,
    // Backend returned 503 "not connected to a portal" — distinct from a
    // network/server error so the UI can point the user at the Portal
    // screen instead of just offering a dead-end "Retry".
    val portalNotConnected: Boolean  = false,
) {
    val displayed: List<Channel>
        get() {
            var base = if (tab == ChannelTab.FAVORITES)
                channels.filter { it.uniqueId in favoriteIds }
            else
                channels

            if (selectedGroupId != null && tab == ChannelTab.ALL) {
                base = base.filter { it.genreId == selectedGroupId }
            }

            return if (query.isBlank()) base
            else base.filter { it.name.contains(query, ignoreCase = true) }
        }

    /** Show recent row only when on the All tab with no search/group filter active. */
    val showRecent: Boolean
        get() = tab == ChannelTab.ALL && query.isBlank() && selectedGroupId == null && recentChannels.isNotEmpty()
}

class ChannelViewModel(private val repository: ChannelRepository) : ViewModel() {

    private val _state = MutableStateFlow(ChannelUiState())
    val state: StateFlow<ChannelUiState> = _state.asStateFlow()

    private var loadJob: Job? = null

    init {
        if (repository.getServerUrl() != null) load()
    }

    /**
     * @param reset clears in-memory + cached state first — used after switching
     *   servers so the previous server's channels don't linger during the refresh.
     */
    fun load(reset: Boolean = false) {
        if (reset) {
            _state.value = _state.value.copy(
                channels        = emptyList(),
                logoMap         = emptyMap(),
                groups          = emptyList(),
                favoriteIds     = emptySet(),
                nowNext         = emptyMap(),
                selectedGroupId = null,
            )
        }
        // Render the on-disk cache immediately (channels, logos, watch history) so
        // the list appears instantly on cold start and survives a briefly-
        // unreachable backend; the network refresh below replaces it silently.
        val cached      = repository.getCachedChannels()
        val cachedLogos = repository.getCachedLogoMap()
        val haveData    = cached.isNotEmpty() || _state.value.channels.isNotEmpty()
        _state.value = _state.value.copy(
            loading            = !haveData,
            error              = null,
            portalNotConnected = false,
            recentChannels     = repository.getWatched(),
            channels       = if (_state.value.channels.isEmpty()) cached else _state.value.channels,
            logoMap        = if (_state.value.logoMap.isEmpty()) cachedLogos else _state.value.logoMap,
        )
        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            runCatching {
                // coroutineScope is load-bearing: a failing `async` propagates to
                // its parent job immediately, so catching only at `await()` still
                // cancels this launch and hands the exception to viewModelScope's
                // (default, crashing) handler. Inside coroutineScope the failure is
                // rethrown here instead, where runCatching can actually catch it —
                // which is what turns a portal-not-connected 503 into the empty
                // state below rather than a crash on launch.
                coroutineScope {
                    val channels = async { repository.getChannelList() }
                    val logos    = async { repository.getLogoMap() }
                    val favs     = async { repository.getFavoriteIds() }
                    val groups   = async { repository.getGroups() }
                    val data = Triple(channels.await(), logos.await(), favs.await())
                    val grps = groups.await()
                    data to grps
                }
            }.onSuccess { (triple, groups) ->
                val (list, logos, favs) = triple
                // Mid-load the server may have fewer channels than are on screen.
                val channels = if (list.loading && list.channels.size < _state.value.channels.size)
                    _state.value.channels else list.channels
                _state.value = _state.value.copy(
                    channels           = channels,
                    logoMap            = logos,
                    favoriteIds        = favs,
                    groups             = groups,
                    loading            = list.loading && channels.isEmpty(),
                    portalNotConnected = false,
                )
                if (list.loading) awaitFullList()
            }.onFailure { e ->
                // A newer load() replaced this one.
                if (e is CancellationException) throw e
                // Backend returns 503 when no portal is connected — point the user
                // at the Portal screen instead of a dead-end "Retry" error.
                val notConnected = e is HttpException && e.code() == 503
                // Keep showing cached channels if we have them; only surface a hard
                // error when there's nothing to display.
                // Report the disconnect even when a cached list is on screen.
                // Gating this on an empty list meant returning users saw a
                // perfectly normal channel list backed by a dead portal, where
                // every channel failed at playback with a generic error and
                // nothing pointed at the cause. The screen keeps showing the
                // cache and puts a banner over it instead.
                _state.value = _state.value.copy(
                    loading            = false,
                    portalNotConnected = notConnected,
                    error              = if (!notConnected && _state.value.channels.isEmpty()) e.message else null,
                )
            }
        }
        // EPG fetch is best-effort — don't block or fail the channel list
        viewModelScope.launch {
            val nowNext = repository.getNowNext()
            if (nowNext.isNotEmpty()) _state.value = _state.value.copy(nowNext = nowNext)
        }
    }

    /** Polls until the server has the whole channel list, showing it as it grows. */
    private suspend fun awaitFullList() {
        repeat(MAX_LOAD_POLLS) {
            delay(LOAD_POLL_MS)
            val list = try {
                repository.getChannelList()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                return@repeat // transient — try again on the next round
            }
            if (!list.loading) {
                // Logos and groups are derived from the channel list, so refresh them too.
                val logos  = repository.getLogoMap()
                val groups = repository.getGroups()
                _state.value = _state.value.copy(
                    channels = list.channels, logoMap = logos, groups = groups, loading = false,
                )
                val nowNext = repository.getNowNext()
                if (nowNext.isNotEmpty()) _state.value = _state.value.copy(nowNext = nowNext)
                return
            }
            if (list.channels.size > _state.value.channels.size) {
                _state.value = _state.value.copy(channels = list.channels, loading = false)
            }
        }
        _state.value = _state.value.copy(loading = false)
    }

    /** Re-read history from prefs — called from MainActivity.onResume so the row
     *  stays fresh after the user returns from the player. */
    fun refreshHistory() {
        _state.value = _state.value.copy(recentChannels = repository.getWatched())
    }

    fun setQuery(q: String) { _state.value = _state.value.copy(query = q) }
    fun setTab(tab: ChannelTab) { _state.value = _state.value.copy(tab = tab) }
    fun setSelectedGroup(id: String?) { _state.value = _state.value.copy(selectedGroupId = id) }

    fun toggleFavorite(channel: Channel) {
        val id    = channel.uniqueId
        val isFav = id in _state.value.favoriteIds
        // Optimistic update
        _state.value = _state.value.copy(
            favoriteIds = if (isFav) _state.value.favoriteIds - id
                          else _state.value.favoriteIds + id,
        )
        viewModelScope.launch {
            runCatching {
                if (isFav) repository.removeFavorite(id) else repository.addFavorite(id)
            }.onFailure {
                // Roll back on network failure
                _state.value = _state.value.copy(
                    favoriteIds = if (isFav) _state.value.favoriteIds + id
                                  else _state.value.favoriteIds - id,
                )
            }
        }
    }

    private companion object {
        const val LOAD_POLL_MS   = 1_500L
        const val MAX_LOAD_POLLS = 120 // about 3 minutes
    }
}
