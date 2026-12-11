# London Underground Timetable Application

This application provides a timetable for the London Underground with the following features:

- **Color-coded lines**: Each Underground line is visually distinct with its official color.
- **Station arrival information**: Displays arrival times for each station on a selected line.
- **Live train tracking**: Real-time tracking of trains across the network with WebSocket updates.

## Features

- Interactive user interface for selecting lines and stations.
- Real-time updates for train schedules.
- **Live Train Tracking**: See trains in motion with:
  - Real-time train positions and destinations
  - Distance progress to next station
  - Passenger load indicators
  - Train status (Running/Delayed)
  - Updates every 30 seconds via WebSocket with cached TfL data between refreshes
- Clear and intuitive design.
- Responsive layout for various screen sizes.

## Getting Started

App is located at tfltrains.archadiaresearch.com

## Usage

- **Lines & Timetables Tab**: Select a line to view stations and timetables
- **Station Information Tab**: Search for specific stations and see all serving lines
- **Live Tracking Tab**: Monitor active trains in real-time with live position updates

## Technologies Used

- **Frontend**: HTML5, CSS3, JavaScript, Socket.io Client
- **Backend**: Node.js with Express, Socket.io Server
- **Real-time Communication**: WebSocket (Socket.io)
- **External API**: TfL (Transport for London) API for real data integration
- **Data**: JSON-based local data (extensible to MongoDB)

## TfL API Integration

The application now integrates with the official Transport for London API to provide:

- **Real Line Information**: Fetch actual tube lines and status
- **Station Search**: Search stations using TfL database
- **Arrival Predictions**: Get next train predictions for stations
- **Service Disruptions**: Display current service information

For detailed integration information, see [TFL_INTEGRATION.md](TFL_INTEGRATION.md)

### API Endpoints

- `GET /api/lines` - Fetch all tube lines
- `GET /api/line/:lineId/status` - Get line status
- `GET /api/stoppoint/search?query=...` - Search stations
- `GET /api/stoppoint/:stopId/arrivals` - Get next arrivals

## Live Train Tracking Features

The Live Tracking feature provides:

- **Train Position**: Current station index along the line
- **Progress Bar**: Visual indicator of distance to next station
- **Passenger Info**: Live passenger load levels (Quiet, Moderate, Busy, Very Busy)
- **Train Status**: Running or Delayed status indicators
- **Destination Info**: Shows which station the train is heading to
- **Real-time Updates**: WebSocket connection ensures live data streaming

## Project Structure

```text
london-underground-timetable/
├── server.js                    # Express server with Socket.io
├── package.json                 # Dependencies
├── README.md                    # This file
└── public/
    ├── index.html              # Main application UI
    ├── stations.json           # Station data
    ├── timetables.json        # Timetable schedules
    ├── stations-data.json     # Station metadata
    └── trains-tracking.json   # Live train data
```

## Future Enhancements

- Integrate with TfL API for real-time data
- Add accessibility features for visually impaired users
- Route planning between stations
- Service alerts and disruptions
- User accounts and saved preferences

## Running the Development Server

For development with auto-reload:

```bash
npm run dev
```

If you are running commands from the workspace root (`Learning_Workspace`), this script will automatically change into `london-underground-timetable` and start the app there.

## Android App

The app can be built as a native Android application using [Capacitor](https://capacitorjs.com/). The Android project lives in `london-underground-timetable/android` and loads the live backend configured in `london-underground-timetable/capacitor.config.json` (`server.url`, currently `https://tfltrains.archadiaresearch.com`). The app requires that backend to be reachable, since all API and WebSocket traffic is served by it.

### Prerequisites

- [Android Studio](https://developer.android.com/studio) (includes the Android SDK)
- JDK 21 or newer
- Node.js 24 or newer

### Build and run

```bash
cd london-underground-timetable
npm install
npm run android:sync   # copy web assets + config into the Android project
npm run android:open   # open the project in Android Studio
```

From Android Studio, select a device or emulator and press **Run**, or build an APK from the command line:

```bash
cd android
./gradlew assembleDebug   # APK at app/build/outputs/apk/debug/app-debug.apk
```

To point the app at a different backend (e.g. a local dev server), edit `server.url` in `capacitor.config.json` and run `npm run android:sync` again. For local testing over plain HTTP, also set `"cleartext": true` under `server`.

## Deployment

This application is ready to be deployed using Docker. A `Dockerfile` and `render.yaml` are included for deploying on Render or any Docker-compatible hosting platform.

---

This project is under active development. Contributions are welcome!
