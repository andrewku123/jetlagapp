const video = document.querySelector<HTMLVideoElement>('#tutorial')

if (video) {
  document.querySelectorAll<HTMLAnchorElement>('.chapter[data-start]').forEach((chapter) => {
    chapter.addEventListener('click', (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || video.error) return
      event.preventDefault()
      video.currentTime = Number(chapter.dataset.start)
      video.focus({ preventScroll: true })
      video.scrollIntoView({ block: 'nearest' })
    })
  })
}
