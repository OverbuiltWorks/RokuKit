' BrightScript unit tests for ChannelLogic.

sub TestCatalogHasExpectedItems()
    items = getCatalogItems()
    assertTrue(items.Count() = 4, "Expected 4 catalog items")
    assertEqual(items[0].id, "demo-001", "First item id should be demo-001")
    assertContains(items[0].title, "Demo Reel", "First title should mention Demo Reel")
end sub

sub TestFormatDuration()
    assertEqual(formatDuration(0), "0:00", "Zero seconds formats as 0:00")
    assertEqual(formatDuration(65), "1:05", "65 seconds formats with leading zero")
    assertEqual(formatDuration(185), "3:05", "185 seconds formats as 3:05")
    assertEqual(formatDuration(-5), "0:00", "Negative seconds clamp to 0:00")
end sub

sub TestDeepLinkResolution()
    validLink = resolveDeepLink({ contentId: "demo-003", mediaType: "episode" })
    assertTrue(validLink.handled, "Known contentId and valid mediaType should resolve")
    assertEqual(validLink.item.title, "Certification Readiness", "Should resolve matching catalog item")

    missingLink = resolveDeepLink({ contentId: "unknown-id", mediaType: "movie" })
    assertFalse(missingLink.handled, "Unknown contentId should not resolve")

    badMedia = resolveDeepLink({ contentId: "demo-001", mediaType: "invalidType" })
    assertFalse(badMedia.handled, "Unsupported mediaType should not resolve")
end sub

sub TestRemoteNavigationFlow()
    state = createNavigationState()
    assertEqual(state.selectedIndex, 0, "Initial focus starts at index 0")
    assertEqual(state.activeView, "home", "Initial view is home")

    state = handleRemoteKey(state, "down")
    assertEqual(state.selectedIndex, 1, "Down key moves focus to item 1")

    state = handleRemoteKey(state, "select")
    assertEqual(state.activeView, "detail", "Select opens detail view")

    state = handleRemoteKey(state, "select")
    assertEqual(state.activeView, "player", "Second select starts playback")
    assertTrue(state.isPlaying, "Playback flag should be true")

    state = handleRemoteKey(state, "options")
    assertTrue(state.showOptions, "Options toggles options menu on")

    state = handleRemoteKey(state, "back")
    assertFalse(state.showOptions, "Back closes options overlay first")
    assertEqual(state.activeView, "player", "Player stays active after closing overlay")

    state = handleRemoteKey(state, "back")
    assertEqual(state.activeView, "detail", "Second back returns from player to detail")
    assertFalse(state.isPlaying, "Leaving player stops playback")
end sub
