import {Deck} from '@deck.gl/core';
import {PolygonLayer, BitmapLayer} from '@deck.gl/layers';
import {ScatterplotLayer} from '@deck.gl/layers';
import {TileLayer} from '@deck.gl/geo-layers';
import {BART_STATIONS} from './bart-stations.js';
import {SF_ZIPCODES} from './sf-zipcodes.js';

// Initialize deck with no layers initially
const deck = new Deck({
  initialViewState: {
    longitude: 5,
    latitude: 5,
    zoom: 5
  },
  controller: true,
  getTooltip: ({object}) => object && object.name,
  layers: []
});

// Fetch both datasets from Flight server and update layers
async function loadFlightData() {
  let pointData = BART_STATIONS;
  let polygonData = SF_ZIPCODES;

  // Fetch points from Flight
  try {
    const res = await fetch('/api/points');
    if (res.ok) {
      pointData = await res.json();
      console.log(`Loaded ${pointData.length} points from Flight server`);
    }
  } catch (err) {
    console.warn('Flight points unavailable, using static data:', err.message);
  }

  // Fetch polygons from Flight
  try {
    const res = await fetch('/api/polygons');
    if (res.ok) {
      const coordinates = await res.json();
      polygonData = [{ contour: coordinates }];
      console.log(`Loaded ${coordinates.length} polygon coordinates from Flight server`);
    }
  } catch (err) {
    console.warn('Flight polygons unavailable, using static data:', err.message);
  }

  const pointLayer = new ScatterplotLayer({
    id: 'ScatterplotLayer',
    data: pointData,
    stroked: true,
    getPosition: d => d.coordinates,
    getFillColor: [0, 255, 0],
    getLineColor: [255, 0, 0],
    getLineWidth: 20,
    radiusScale: 100000,
    pickable: true
  });

  const polygonLayer = new PolygonLayer({
    id: 'PolygonLayer',
    data: polygonData,
    getPolygon: d => d.contour,
    getFillColor: [0, 0, 255],
    getLineColor: [255, 0, 0],
    getLineWidth: 20,
    lineWidthMinPixels: 1,
    pickable: true
  });

  // ESRI Ocean basemap tile layer
  const basemap = new TileLayer({
    id: 'esri-ocean-basemap',
    data: 'https://services.arcgisonline.com/ArcGIS/rest/services/Ocean/World_Ocean_Base/MapServer/tile/{z}/{y}/{x}',
    minZoom: 0,
    maxZoom: 16,
    tileSize: 256,
    renderSubLayers: props => {
      const {boundingBox} = props.tile;
      return new BitmapLayer(props, {
        data: null,
        image: props.data,
        bounds: [boundingBox[0][0], boundingBox[0][1], boundingBox[1][0], boundingBox[1][1]]
      });
    }
  });

  deck.setProps({ layers: [basemap, polygonLayer, pointLayer] });
}

loadFlightData();