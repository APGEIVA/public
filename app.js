import {Deck} from '@deck.gl/core';
import {PolygonLayer} from '@deck.gl/layers';
import {ScatterplotLayer} from '@deck.gl/layers';
import {BART_STATIONS} from './bart-stations.js';
import {SF_ZIPCODES} from './sf-zipcodes.js';

const pointLayer = new ScatterplotLayer({
  id: 'ScatterplotLayer',
  data: BART_STATIONS,
  
  stroked: true,
  getPosition: d => d.coordinates,
  getFillColor: [0, 255, 0],
  getLineColor: [255, 0, 0],
  getLineWidth: 20,
  radiusScale: 100000,
  pickable: true
});

// Initialize deck with static fallback data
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

// Fetch 3D polygon coordinates from Flight server and update layers
async function loadFlightData() {
  try {
    const response = await fetch('/api/polygons');
    if (!response.ok) throw new Error(`Flight query failed: ${response.statusText}`);
    
    const coordinates = await response.json(); // Array of [x, y, z] triples

    // Replace the static sf-zipcodes contour with live Flight data
    const polygonData = [{ contour: coordinates }];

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

    deck.setProps({ layers: [polygonLayer, pointLayer] });
    console.log(`Loaded ${coordinates.length} 3D coordinates from Flight server`);
  } catch (err) {
    console.warn('Flight server unavailable, using static data:', err.message);

    // Fallback to static sf-zipcodes
    const polygonLayer = new PolygonLayer({
      id: 'PolygonLayer',
      data: SF_ZIPCODES,
      getPolygon: d => d.contour,
      getFillColor: [0, 0, 255],
      getLineColor: [255, 0, 0],
      getLineWidth: 20,
      lineWidthMinPixels: 1,
      pickable: true
    });

    deck.setProps({ layers: [polygonLayer, pointLayer] });
  }
}

loadFlightData();