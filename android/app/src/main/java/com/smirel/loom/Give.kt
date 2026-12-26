package com.smirel.loom

import kotlin.math.abs

/**
 * A finger that goes on past the end of a page. The web view scrolls by itself up to the end; from there on it hears of a
 * finger that has stopped, and the page is told how far the real one went on (Room.tsx draws that). On the way back the
 * page has all of that undone first, and then scrolls again from the very place where it stopped. Nothing ever sets a
 * scroll position, so a page can neither leap nor hold a finger up.
 *
 * Where the ends are the page says: how far each is from what is seen, when a finger lands and while it scrolls. A guess
 * that is a few px off only lets the end begin a little sooner or later. All in px of the screen.
 */
class Give(private val slop: Float) {
    /** Where on the screen the finger has the page at its beginning (it goes on down) and at its end (it goes on up). */
    private var first = Float.MAX_VALUE
    private var last = -Float.MAX_VALUE
    private var downX = 0f
    private var downY = 0f
    private var heard = 0f
    /** Another finger, or a swipe to the side: this touch is none of ours. */
    private var off = false
    private var upright = false
    private class Place(val at: Long, val finger: Float, val heard: Float)
    private val places = ArrayDeque<Place>()

    /** How far the finger is past the end: less than nothing above the screen's end of the page, more below its beginning. */
    var pull = 0f
        private set

    fun down(x: Float, y: Float, at: Long) {
        leave()
        off = false
        upright = false
        downX = x
        downY = y
        heard = y
        places.clear()
        places.addLast(Place(at, y, y))
    }

    /** Where the web view is to believe the finger. */
    fun move(x: Float, y: Float, at: Long): Float {
        if (off) return y
        if (!upright && maxOf(abs(x - downX), abs(y - downY)) > slop) {
            if (abs(x - downX) > abs(y - downY)) {
                leave()
                off = true
                return y
            }
            upright = true
        }
        heard = y.coerceIn(last, first)
        pull = y - heard
        places.addLast(Place(at, y, heard))
        if (places.size > 24) places.removeFirst()
        return heard
    }

    /** How fast the real finger goes, in px of the screen per ms. */
    fun speed(): Float {
        val now = places.last()
        val then = places.first { now.at - it.at <= SPEED_OVER_MS }
        return if (now.at - then.at < 8) 0f else (now.finger - then.finger) / (now.at - then.at)
    }

    fun leave() {
        first = Float.MAX_VALUE
        last = -Float.MAX_VALUE
        pull = 0f
        off = true
    }

    /** How far the page can still go each way, seen at `at`. */
    fun ends(toFirst: Float, toLast: Float, at: Long, landed: Boolean) {
        if (off) return
        val then = (places.lastOrNull { it.at <= at } ?: places.first()).heard
        // The web view keeps the first bit of every drag to itself, and has to hear more than that: less is a tap.
        val kept = if (landed) slop * 1.4f else 0f
        last = minOf(heard, then - toLast - kept)
        first = maxOf(heard, then + toFirst + kept)
    }

    private companion object { const val SPEED_OVER_MS = 50 }
}
