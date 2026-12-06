// Guest pages (the "(guest)" folder name groups them without adding to the URL).
//
// They run in the browser only: the guest token, the event and the saved names all
// live in the phone's localStorage, and the camera and kiosk need browser APIs.
// So the server sends the page shell and the browser renders everything.
export const ssr = false;
